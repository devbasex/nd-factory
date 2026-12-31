import { type PullBlock, pullBlockOf } from "@nd-factory/contracts/answerable";
import { PULL_CI_FIELDS, pullCiOf } from "@nd-factory/contracts/pull-ci";
import type { ApprovalIssuer, UnreadWaiting } from "@nd-factory/contracts/rows/decisions";
import { TRIAGE_COMMANDS } from "@nd-factory/contracts/triage";
import { redact } from "@nd-factory/core/redact";
import { z } from "zod";
import { ndApprovalsTriageCommand } from "./approval-triages.ts";
import { intakeText, readIntakes } from "./approvals-status.ts";
import { RELAY_ROOT } from "./collect.ts";
import { type CommandRunner, createCommandRunner } from "./command.ts";
import { containerPlace } from "./hook.ts";
import type { Io } from "./io.ts";
import { ASK_STEP } from "./session-asks.ts";
import type { ApprovalIntake, PlaceApproval, PlaceApprovals } from "@nd-factory/contracts/runtime-channel/sessions";
import { type Askers, issuerOf, readSessionApprovalsOr, type SessionPlace } from "./session-approvals.ts";
import { isSkipped, listSessions } from "./sessions.ts";
import { ndApprovalsStatsCommand } from "./triage-ledger.ts";

// セッションのコンテナの中の `nd-approvals`（docs/nd-factory/detail/session-claude.md の「承認の行を確かめる」）。
// nd ランタイムがこのコンテナからフロントへ送る承認の行を、同じ読み方（readSessionApprovals）で読み、1 行ずつ出す。
// サーバーの側の重ね合わせとフロントの描き方は、ここでは見えない。ただし PR を持つ依頼は、PR の CI か先頭のせいでフロントに出ない理由を、
// サーバーと同じ判定（pullBlockOf）で添える。出ていないことに気づけないと、承認を待ち続けるため（#3671）

/** 今のコンテナを指す場所。コンテナの ID はサーバーへ送らないので、見分けるための仮の値 */
const THIS_CONTAINER = "this-container";
/** `gh` の 1 回の時間の上限 */
const GH_TIMEOUT_MS = 30_000;
/** 同じ判断が 2 行以上で出ているときの印 */
export const OVERLAP_MARK = "[重なり]";

const USAGE = `使い方: nd-approvals
  nd ランタイムがこのコンテナからフロントへ送る承認の行を、1 行ずつ出す（種類・出した者・リポジトリ・Issue・工程・digest・内容）。
  行の終わりに、サーバーの受付（受付済み・待たせています・断られました・送る前・受付は確かめられません）を出す。
  同じ Issue に 2 行以上あれば、行の頭に ${OVERLAP_MARK} を付ける。
  PR の CI か先頭のせいでフロントに出ていない行は、その理由を受付の前に出す。
  ワーカーとレフェリーの行は、まずオーガナイザーが nd-approvals answer・escalate・withdraw で捌く（nd-approvals answer --help）。
nd-approvals stats [--days <日数>]
  捌きの控えとバトラーの会話の記録から、直近の日数（既定は 7）の捌きの数・人へ出した数・期限切れの数・頼み 1 つあたりの費用を出す`;

/** 出した者の名前（#1385・#1445） */
const ISSUER_NAMES: Readonly<Record<ApprovalIssuer, string>> = { worker: "ワーカー", referee: "レフェリー", organizer: "オーガナイザー", butler: "バトラー" };

/** 載せられなかった理由の文 */
const UNREAD_NAMES: Readonly<Record<UnreadWaiting["reason"], string>> = {
  origin_unreadable: "サブリポジトリの origin を読めない",
  tracker_unreadable: "サブリポジトリの課題の管理先を読めない",
  output_broken: "ndf を読めないか、ndf の出力が壊れている",
  item_unknown: "項目の形が合わない",
  limit_exceeded: "送る上限を超えた",
};

/** フロントに出ない理由の文。ここで PR を読めなくても、サーバーは読めていることがあるので、出ていないとは言わない */
const BLOCK_NOTES: Readonly<Record<PullBlock, string>> = {
  unreadable: "フロントに出ているか確かめられない: PR を読めない",
  ci_pending: "フロントに出ていない: PR の CI が終わっていない",
  ci_failure: "フロントに出ていない: PR の CI が落ちている",
  ci_none: "フロントに出ていない: PR に CI のチェックが無い",
  head_moved: "フロントに出ていない: PR の先頭が、承認資料の先頭と違う",
};

const PULL_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { headRefOid commits(last: 1) { nodes { commit { ${PULL_CI_FIELDS} } } } } } }`;
const pullOutput = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({ headRefOid: z.string(), commits: z.object({ nodes: z.array(z.object({ commit: z.unknown() })) }) }) }) }) });

/** 行の PR の今の値のせいで、フロントに出ない理由。PR を持たないか、出ない理由が無ければ null */
async function blockOf(gh: CommandRunner, { repository, pr, material }: PlaceApproval): Promise<PullBlock | null> {
  if (pr === null) return null;
  const [owner, name] = repository.split("/");
  try {
    const result = await gh(["api", "graphql", "-f", `query=${PULL_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`], { timeoutMs: GH_TIMEOUT_MS });
    const { headRefOid, commits } = pullOutput.parse(JSON.parse(result.stdout)).data.repository.pullRequest;
    const ci = pullCiOf(commits.nodes[0]?.commit);
    return pullBlockOf(material.merge?.head ?? null, ci === null ? null : { head_sha: headRefOid, ci });
  } catch {
    // gh が無い・時間切れ・サインインしていない・形が違う。どれも「確かめられない」と行に出す
    return "unreadable";
  }
}

/** 行の種類。承認の行の元（`ndf run`・計画・`ndf ask` の質問か検証依頼） */
function kindOf({ source, step }: PlaceApprovals["approvals"][number]): string {
  if (source === "run") return "ndf run";
  if (source === "plan") return "計画";
  return step === ASK_STEP ? "質問" : "検証依頼";
}

/**
 * 承認の行を 1 行ずつの文にする。同じリポジトリの同じ Issue か同じ digest が 2 行以上あれば、どれにも印を付ける。最後に件数の行を足す。
 * askers は、このコンテナのオーガナイザーとバトラーの会話（出した者を見分ける）。blocks は、PR のせいでフロントに出ない行と、その理由。
 * intakes は、要約値から引く受付の結果
 */
export function approvalLines(places: readonly PlaceApprovals[], askers: Askers = new Map(), blocks: ReadonlyMap<PlaceApproval, PullBlock> = new Map(), intakes: ReadonlyMap<string, ApprovalIntake> = new Map()): string[] {
  const rows = places.flatMap(({ approvals }) => approvals);
  const keys = rows.map(({ repository, issue, digest }) => [issue === null ? null : `${repository.toLowerCase()}#${issue}`, digest] as const);
  const count = new Map<string, number>();
  for (const key of keys.flat()) if (key !== null) count.set(key, (count.get(key) ?? 0) + 1);
  let overlaps = 0;
  const lines = rows.map((row, i) => {
    const overlap = (keys[i] ?? []).some((key) => key !== null && (count.get(key) ?? 0) > 1);
    if (overlap) overlaps += 1;
    const block = blocks.get(row);
    // 内容は伏せ字を通す。資料（material）は出さない
    const what = redact(row.what) as string;
    const fields = [kindOf(row), ISSUER_NAMES[issuerOf(row, askers)], row.repository, row.issue === null ? "-" : `#${row.issue}`, row.step, row.digest, what, ...(block === undefined ? [] : [BLOCK_NOTES[block]]), intakeText(intakes.get(row.digest))];
    return `${overlap ? `${OVERLAP_MARK} ` : ""}${fields.join("\t")}`;
  });
  return [...lines, `承認の行: ${rows.length} 行（重なり: ${overlaps} 行）`];
}

/** このコンテナのオーガナイザーとバトラーの会話。hook が共有の場所に書いたセッションファイルから読む。読めなければ空 */
async function askersHere(io: Io, relayRoot: string): Promise<Askers> {
  try {
    const place = await containerPlace(io.home, relayRoot);
    const sessions = place === null ? [] : await listSessions(place.dir, place.id);
    return new Map(sessions.flatMap((one) => (!isSkipped(one) && one.role !== "conductor" ? [[one.sessionId, one.role] as const] : [])));
  } catch {
    // 読めなければ、質問はどれもワーカーのものとして出す
    return new Map();
  }
}

/** このコンテナの承認の、受付の結果。nd ランタイムが共有の場所に書いたファイルから読む。読めなければ空 */
async function intakesHere(io: Io, relayRoot: string): Promise<ReadonlyMap<string, ApprovalIntake>> {
  try {
    const place = await containerPlace(io.home, relayRoot);
    return place === null ? new Map() : await readIntakes(place.dir);
  } catch {
    // 受けられたとは言わず、どの行も「受付は確かめられません」と出す
    return new Map();
  }
}

/** このコンテナで待っている依頼のうち、要約値が digest のもの。読めないか、もう待っていなければ null @internal */
export async function originHere(run: SessionPlace["run"], digest: string): Promise<PlaceApproval | null> {
  try {
    const { places } = await readSessionApprovalsOr([{ container_id: THIS_CONTAINER, run }]);
    return places.flatMap(({ approvals }) => approvals).find((row) => row.digest === digest) ?? null;
  } catch {
    // 元の依頼を読めないことは、断られたときにコマンドが出す
    return null;
  }
}

const isTriageCommand = (word: string | undefined): word is (typeof TRIAGE_COMMANDS)[number] => (TRIAGE_COMMANDS as readonly (string | undefined)[]).includes(word);

/**
 * `nd-approvals`。今のコンテナで承認の行を読み、出す。読めなければ 1。
 * `nd-approvals answer|escalate|withdraw` は、オーガナイザーが依頼を捌く返し（approval-triages.ts）
 */
export async function ndApprovalsCommand(args: readonly string[], io: Io, run: SessionPlace["run"] = (command) => createCommandRunner(command), relayRoot: string = RELAY_ROOT): Promise<number> {
  const [first, ...rest] = args;
  if (isTriageCommand(first)) return await ndApprovalsTriageCommand(first, rest, io, { relayRoot, originOf: async (digest) => await originHere(run, digest) });
  if (first === "stats") return await ndApprovalsStatsCommand(rest, io, run("ndf"));
  if (args.length > 0) {
    io.err(USAGE);
    return 2;
  }
  const { places, unread, unreadClones } = await readSessionApprovalsOr([{ container_id: THIS_CONTAINER, run }]);
  if (unread.some(({ reason }) => reason === "version")) {
    // 0 行とは言わない。承認を待っていても、この版の形を読めない（#1608）
    io.err("承認の行を読めませんでした（0 行とは限りません）。ndf supervisor --status の形の版（metrics.status_version）を、この nd ランタイムは読めません。NDF か nd ランタイムを更新してください");
    return 1;
  }
  if (places.length === 0) {
    io.err("承認の行を読めませんでした。セッションのコンテナの中で、リポジトリのクローン（/work/<名前>）と ndf があるかを確かめてください");
    return 1;
  }
  const gh = run("gh");
  const blocks = await Promise.all(places.flatMap(({ approvals }) => approvals).map(async (row) => [row, await blockOf(gh, row)] as const));
  const shown = new Map(blocks.flatMap(([row, block]) => (block === null ? [] : [[row, block] as const])));
  for (const line of approvalLines(places, await askersHere(io, relayRoot), shown, await intakesHere(io, relayRoot))) io.out(line);
  const missing = places.flatMap((place) => place.unread);
  if (missing.length === 0) return 0;
  io.err(`承認の行を全部は読めませんでした（上の行のほかにも待っているかもしれません）。${missing.map(({ reason, count }) => `${UNREAD_NAMES[reason]}: ${count} 件`).join("、")}`);
  // 直す所を人が探さずに済むよう、読めなかったクローンの場所と理由を 1 行ずつ出す（#3868）
  for (const { path, repository, why } of unreadClones) io.err(`読めなかったクローン: ${path}（${repository ?? "リポジトリの名前は分からない"}）: ${why.replace(/\s+/g, " ").trim()}`);
  return 1;
}
