import { mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { APPROVAL_TRIAGES_MAX, type ApprovalTriage, type ApprovalTriageResult, triageReturn, type TriageReturn } from "@nd-factory/contracts/machine-endpoint";
import { ndfAskRetractArgs } from "@nd-factory/contracts/ndf-run";
import { mockProblem, RELAY_HEAD_NAMES, relayMissing, relayProblems } from "@nd-factory/contracts/relay-rules";
import type { SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { type ApprovalGate, type ApprovalMaterial, ASK_TEXT_MAX, askEvidence, RELAY_APPROVAL_WORDS, RELAY_DOCUMENT_KINDS, RELAY_DOCUMENT_NOTE_MAX, RELAY_DOCUMENT_TITLE_MAX, RELAY_VERIFY_WORDS, relayMaterial, type RelayMaterial, relayOption, relayUnmatched } from "@nd-factory/contracts/rows/decisions";
import { REDACTED, secretShapeIn } from "@nd-factory/contracts/secret-shapes";
import { type Clock, createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { z } from "zod";
import { cut } from "./approvals.ts";
import { heldTriageText, UNREGISTERED } from "./approvals-status.ts";
import { RELAY_ROOT } from "./collect.ts";
import { receiveFile } from "./command.ts";
import { heldSweepScript } from "./held-secrets.ts";
import { containerPlace } from "./hook.ts";
import type { Io } from "./io.ts";
import { failureOf, WAITING_MARK_SCRIPT } from "./ndf-runs.ts";
import { readJsonFile } from "./questions.ts";
import { withAbsentDocuments } from "./relay-absent-files.ts";
import { type DocumentResolver, documentsOf, sessionDocumentResolver } from "./relay-documents.ts";
import type { SessionPlace } from "./session-approvals.ts";
import { writeFileAtomic } from "./state.ts";
import { appendLedger, LEDGER_PATH, ledgerEntryOf } from "./triage-ledger.ts";

// オーガナイザーが先に捌く（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」、#1385）。
// コンテナの中の `nd-approvals answer|escalate|withdraw` は、サーバーへ直に送らない（コンテナはマシンの鍵を持たない）。
// hook と同じ共有の場所（`/nd-relay/<コンテナ>/triages/`）へ返しを 1 件書き、nd ランタイムがマシンの鍵で API へ送り、結果を同じ場所へ書き戻す。
// 名前は `<返しの ID>.request` と `<返しの ID>.result`。コマンドは結果を 60 秒まで待つ

const TRIAGES_DIR = "triages";
const REQUEST_NAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.request$/;
/** 返しのファイルの大きさの上限（取り次ぎの資料の根拠の抜粋を含む） */
const FILE_MAX_BYTES = 262_144;
/** コマンドが結果を待つ長さと、見に行く間隔（ミリ秒） */
const TRIAGE_WAIT_MS = 60_000;
const POLL_MS = 500;
/** nd ランタイムが、コンテナの依頼と返しと、待っている質問と承認の印を見に行く間隔（ミリ秒）。1 回につきコンテナごとに `docker exec` を 1 回だけ打つ */
export const RELAY_POLL_MS = 5_000;

/** 返しのファイル。どのコンテナのものかは、書いた場所で nd ランタイムが決める */
const requestFile = triageReturn;
/**
 * 結果のファイル。recorded は受けた（issue は依頼の Issue の `owner/name#番号`。分からなければ null で、前の版は書かない）、
 * refused はサーバーが断った（理由）、failed は送れなかったか、NDF で取り下げられなかった（文）
 */
const resultFile = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("recorded"), issue: z.string().max(200).nullish() }),
  // text は断られた理由を添える文（取り次ぎの資料の選択肢が元の質問の選択肢に当たらないとき、使える選択肢の名前。#1489）。
  // 上限は、抜けた資料の名前を、元の質問が持てる 20 件まで並べても収まる長さ（#3880）
  z.strictObject({ result: z.literal("refused"), status: z.int(), reason: z.string().max(100), text: z.string().max(20_000).optional() }),
  z.strictObject({ result: z.literal("failed"), text: z.string().max(2_000) }),
]);
export type TriageOutcome = z.infer<typeof resultFile>;

// ---- コンテナの中のコマンド ----

const USAGE = `使い方:
  nd-approvals answer <digest> --word <回答の語> [--option <選択肢>] [--text <文>] [--step <番号>]
      自分で回答する。回答の語は approved・request_changes（文が必要）・reply（ndf ask の質問）・as_expected・different・cannot（検証依頼）。
      要求の承認・リリースの承認・取り返しのつかない操作には、オーガナイザーもバトラーも回答できない。人へ出す
  nd-approvals escalate <digest> --file <取り次ぎの資料の JSON>
      人へ出す。資料は language・title・premise（前提。何の話か）・problem（課題。今、何に困っているか）・to_decide（決めたいこと）・
      target（承認の対象。title と、あれば version・url）・decide（決めること。1 文）・recommendation（option と reason。理由は 2 文まで）・
      headline（何を決めるかの 1 文の要約。日本語は 15 文字、英語は 26 文字まで。通知の題になる。省くと元の要約か依頼の題が出る）・
      points（要点。1〜5 個で 1 つ 1 文）・options（2〜4 個の label と description。description は選ぶと利用者に何が起きるか。
      承認は word に ${RELAY_APPROVAL_WORDS.join("・")}、検証依頼は ${RELAY_VERIFY_WORDS.join("・")} のどれか。ndf ask の質問は word を書かず、
      option に当たる元の質問の選択肢の名前を書く。名前が元の選択肢と同じなら省ける）・free_text（既定は true）・
      evidence（読む資料を読む順に。kind・ref・title・note。kind は ${RELAY_DOCUMENT_KINDS.join("・")} のどれか。
      ref は owner/name#番号[:節の見出し]・owner/name:<パス>[:行[-行]]・owner/name@<SHA>。リンクと中身（変わるファイル・CI の結果・
      節や行の抜粋）は ref から取るので、url と抜粋は書かない。note に points と同じ文は書けない）
      要求の承認では、モックを nd-doc publish で共有文書に出し、evidence の先頭に kind を mock、ref を共有文書の URL にして置く。
      フロントは「動かす」を押すまでスクリプトを動かさない。モックは、スクリプトを動かさなくても主な場面が見える形（場面を同じページの中に並べるなど）で出す。
      モックが無ければ no_mock に無い理由（見た目を変えないなら、そのこと）を書く。
      どちらも無ければ断られる。
      premise・problem・to_decide は必ず書く。元の依頼にあった承認の対象は target に、資料（ファイル・Issue・PR・コミット）は evidence に残す
      （コマンドの出力とリンクは残さなくてよい）。抜けていれば断られ、抜けた項目の名前がすべて返る。
      元の依頼のファイルが既定のブランチに無ければ、そのファイルを持つ PR を evidence で指す。開いている PR のどれにも無ければ、
      evidence に書かなくてよい。指せなかったことは、仕組みが資料に書き足す。
      プロジェクトに登録していないリポジトリのファイルとコミットと、見つからないコミットも、evidence に書かない。確かめられなかった資料として、仕組みが書き足す
  nd-approvals withdraw <digest> --reason <文>
      取り下げる（ndf ask の質問と検証依頼だけ）
  nd-approvals escalate-failure <digest> --reason <人へ回す理由> --todo <人がすること>
      キューの失敗を人へ回す。<digest> は、止まりの対処を頼む文に書かれたもの。文は利用者の言語で、それぞれ 1,000 文字まで
  <digest> は nd-approvals の行の digest か、オーガナイザーへの頼みの文に書かれたもの`;

// 取り次ぎの資料のファイル（#1488）。長さと文の数は relayProblems が直し方を添えて確かめ、読む資料の種類も relayProblems が確かめる（コマンドの出力に、指せないわけを添える）
const documentInput = z.strictObject({
  kind: z.string().min(1).max(20),
  ref: askEvidence.shape.ref,
  title: z.string().min(1).max(RELAY_DOCUMENT_TITLE_MAX),
  note: z.string().min(1).max(RELAY_DOCUMENT_NOTE_MAX),
});
const relayInput = z.strictObject({
  language: relayMaterial.shape.language,
  title: relayMaterial.shape.title,
  // 依頼の前置きと同じ項目。抜けは、元の依頼にあった対象と資料の抜けと 1 回で並べて返せるよう、ここでなく API が断る（#3880）
  premise: relayMaterial.shape.premise,
  problem: relayMaterial.shape.problem,
  to_decide: relayMaterial.shape.to_decide,
  target: relayMaterial.shape.target,
  // 通知の題に使う 1 文の要約。長くても断らずに切る。切ってから伏せると、秘密の形が崩れて伏せ字に当たらない
  headline: z.string().transform((value) => (secretShapeIn(value) === null ? cut(value, ASK_TEXT_MAX) : REDACTED)).optional(),
  decide: z.string().min(1),
  recommendation: relayMaterial.shape.recommendation,
  points: z.array(z.string().min(1)),
  options: z.array(relayOption).min(2).max(4),
  free_text: z.boolean().optional(),
  evidence: z.array(documentInput).max(20).optional(),
  no_mock: relayMaterial.shape.no_mock,
});

/** 前提・課題・決めたいことと、1 文の要約の空の文を、書かれていないものとして外す。空の文だけを先に断ると、ほかの抜けた項目と 1 回で返せない */
function withoutBlankHead(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  return Object.fromEntries(Object.entries(raw).filter(([key, value]) => !((key in RELAY_HEAD_NAMES || key === "headline") && typeof value === "string" && value.trim() === "")));
}

/** 違反の場所（例: `evidence[0].kind`）。根は「資料」 */
function issuePath(path: readonly PropertyKey[]): string {
  const text = path.map((key, i) => (typeof key === "number" ? `[${key}]` : `${i === 0 ? "" : "."}${String(key)}`)).join("");
  return text === "" ? "資料" : text;
}

/** 違反 1 件を、場所と期待する値の 1 行にする */
function issueLine(issue: z.core.$ZodIssue): string {
  const where = issuePath(issue.path);
  switch (issue.code) {
    case "invalid_value":
      return `${where}: ${issue.values.map(String).join("・")} のどれか`;
    case "invalid_type":
      return `${where}: ${issue.expected} の値が要ります`;
    case "unrecognized_keys":
      return `${where}: 知らない項目 ${issue.keys.join("・")} があります`;
    case "too_small":
      return `${where}: ${issue.origin === "array" ? `${String(issue.minimum)} 個以上` : `${String(issue.minimum)} 文字以上`}`;
    case "too_big":
      return `${where}: ${issue.origin === "array" ? `${String(issue.maximum)} 個まで` : `${String(issue.maximum)} 文字まで`}`;
    default:
      return `${where}: ${issue.message}`;
  }
}

/**
 * 取り次ぎの資料のファイルを、送る形にする。形・書き方の決まり（relayProblems）・読む資料の指す先を確かめ、読む資料は ref から作ったリンクと、実物から取った中身を持つ。
 * 合わなければ、直す所ごとの 1 行
 */
export async function relayOf(raw: unknown, resolver: DocumentResolver): Promise<{ readonly relay: RelayMaterial } | { readonly problems: readonly string[] }> {
  const parsed = relayInput.safeParse(withoutBlankHead(raw));
  if (!parsed.success) return { problems: parsed.error.issues.map(issueLine) };
  const { evidence = [], free_text = true, ...rest } = parsed.data;
  const problems = relayProblems({ ...rest, evidence });
  if (problems.length > 0) return { problems };
  const documents = await documentsOf(evidence, resolver);
  if ("problems" in documents) return documents;
  return { relay: { ...rest, free_text, evidence: documents.documents } };
}

const ANSWER_WORDS = ["approved", "request_changes", "reply", "as_expected", "different", "cannot"] as const;
type AnswerWord = (typeof ANSWER_WORDS)[number];
const isAnswerWord = (word: string): word is AnswerWord => (ANSWER_WORDS as readonly string[]).includes(word);

/** コマンドの引数から返し 1 件を作る。形が違えば、何が違うかの文 */
async function triageOf(action: string, args: readonly string[], resolver: DocumentResolver): Promise<TriageReturn | string> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], options: { word: { type: "string" }, option: { type: "string" }, text: { type: "string" }, step: { type: "string" }, file: { type: "string" }, reason: { type: "string" }, todo: { type: "string" } }, allowPositionals: true, strict: true });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const { values, positionals } = parsed;
  const [digest] = positionals;
  if (positionals.length !== 1 || digest === undefined) return "<digest> を 1 つ指定してください";
  const base = { request_id: newIdempotencyKey(createClock()), digest };
  let item: unknown;
  if (action === "answer") {
    if (values.word === undefined || !isAnswerWord(values.word)) return `--word は ${ANSWER_WORDS.join("・")} のどれかです`;
    item = { ...base, action, word: values.word, ...(values.option === undefined ? {} : { option: values.option }), ...(values.text === undefined ? {} : { text: values.text }), ...(values.step === undefined ? {} : { step: Number(values.step) }) };
  } else if (action === "escalate") {
    if (values.file === undefined) return "--file で取り次ぎの資料の JSON を指定してください";
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(values.file, "utf8"));
    } catch {
      return `取り次ぎの資料 ${values.file} を JSON として読めません`;
    }
    const relay = await relayOf(raw, resolver);
    if ("problems" in relay) return ["取り次ぎの資料を直してください（場所: 直し方）:", ...relay.problems.map((line) => `  ${line}`)].join("\n");
    item = { ...base, action, relay: relay.relay };
  } else if (action === "escalate-failure") {
    if (values.reason === undefined || values.todo === undefined) return "--reason で人へ回す理由、--todo で人がすることを書いてください";
    item = { ...base, action, reason: values.reason, todo: values.todo };
  } else {
    if (values.reason === undefined) return "--reason で取り下げる理由を書いてください";
    item = { ...base, action, reason: values.reason };
  }
  const checked = requestFile.safeParse(item);
  return checked.success ? checked.data : "返しの形が違います（digest は 64 桁の 16 進数、文は 2,000 文字（escalate-failure は 1,000 文字）まで）";
}

/** 人へ出す返しに、元の依頼のファイルのうち既定のブランチに無いもの（#3905）と、登録していないリポジトリのもの（#3912）、見つからないコミット（#3919）を足す。notes は、足せなかったものの直し方で、断られたときに出す */
async function withOriginFiles(item: TriageReturn, resolver: DocumentResolver, originOf: TriageDeps["originOf"]): Promise<{ readonly item: TriageReturn; readonly notes: readonly string[] }> {
  if (item.action !== "escalate" || originOf === undefined) return { item, notes: [] };
  const origin = await originOf(item.digest);
  if (origin === null) return { item, notes: ["元の依頼を読めず、元の依頼のファイルとコミットがあるかを確かめられませんでした。ファイルかコミットの資料が抜けていると出たら、もう一度打ってください"] };
  const { relay, notes } = await withAbsentDocuments(item.relay, origin.material ?? null, origin.repository, resolver);
  return { item: { ...item, relay }, notes };
}

/** 結果を人の読む 1 行にする */
function outcomeLine(outcome: TriageOutcome): string {
  if (outcome.result === "recorded") return "受けました";
  if (outcome.result === "failed") return `送れませんでした: ${outcome.text}`;
  const head = outcome.reason === UNREGISTERED ? `受けられませんでした（${outcome.reason}）` : `断られました（${outcome.status} ${outcome.reason}）`;
  return `${head}${outcome.text === undefined ? "" : `: ${outcome.text}`}`;
}

// resolver は読む資料の指す先を確かめるもの。既定はコンテナに置かれたプロジェクトの設定の写しのリポジトリのクローンで確かめる
// originOf は要約値の元の依頼を読むもの。読めなければ null（#3905）
type TriageDeps = RelayWait & { relayRoot?: string; ledgerPath?: string; clock?: Clock; resolver?: DocumentResolver; originOf?: (digest: string) => Promise<TriageOrigin | null> };

/**
 * `nd-approvals answer|escalate|withdraw`。共有の場所へ返しを書き、nd ランタイムが書き戻す結果を待って出す。
 * 終了コード: 0 受けた・1 断られたか届かなかった・2 引数の誤り
 */
export async function ndApprovalsTriageCommand(action: string, args: readonly string[], io: Io, deps: TriageDeps = {}): Promise<number> {
  const resolver = deps.resolver ?? (await sessionDocumentResolver(io));
  const read = await triageOf(action, args, resolver);
  if (typeof read === "string") {
    io.err(read);
    io.err(USAGE);
    return 2;
  }
  const place = await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT);
  if (place === null) {
    io.err("nd-approvals answer・escalate・withdraw・escalate-failure は、セッションのコンテナの中で実行します");
    return 1;
  }
  const { item, notes } = await withOriginFiles(read, resolver, deps.originOf);
  const outcome = await relayAndWait(join(place.dir, TRIAGES_DIR), item, resultFile, deps);
  if (outcome === null) {
    io.err(NOT_DELIVERED);
    return 1;
  }
  io.out(outcomeLine(outcome));
  if (outcome.result === "refused" && outcome.reason === "item_invalid") for (const note of notes) io.out(note);
  if (outcome.result !== "recorded") return 1;
  // 控えを書けなくても、捌きはもう受けられている。書けなかったことだけを出す
  const problem = await appendLedger(deps.ledgerPath ?? LEDGER_PATH, ledgerEntryOf(item, outcome.issue ?? null, (deps.clock ?? createClock()).now()));
  if (problem !== null) io.err(`捌きの控え（${deps.ledgerPath ?? LEDGER_PATH}）に書けませんでした: ${problem}`);
  return 0;
}

/** 結果が待つ時間のうちに届かなかったときの文 */
export const NOT_DELIVERED = `${TRIAGE_WAIT_MS / 1000} 秒のうちに nd ランタイムから結果が届きませんでした。nd ランタイムが動いているかを確かめて、もう一度打ってください`;

/** コマンドが結果を待つ長さと間隔 */
export type RelayWait = {
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 結果がまだ無いたびに、待った長さを渡して呼ぶ */
  whileWaiting?: (waitedMs: number) => Promise<void>;
};

/**
 * コンテナの中のコマンドの側。共有の場所の置き場 dir へ依頼を 1 件書き、nd ランタイムが書き戻す結果を、形 schema で待って返す。
 * 届かなければ null で、届かなかった依頼は残さない（後から届いて、知らないうちに当たらないようにする）。
 * 待つ間は依頼のファイルを開いたままにする。nd ランタイムは、開いているプロセスから、依頼を出した会話を見分ける（caller-role.ts）
 */
export async function relayAndWait<T>(dir: string, item: { readonly request_id: string }, schema: z.ZodType<T>, deps: RelayWait = {}): Promise<T | null> {
  const path = (kind: "request" | "result"): string => join(dir, `${item.request_id}.${kind}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFileAtomic(path("request"), JSON.stringify(item), 0o600);
  // 開けなくても、依頼は届ける（会話を見分けられないだけにする）
  const held = await open(path("request")).catch(() => null);
  try {
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const pollMs = deps.pollMs ?? POLL_MS;
    for (let waited = 0; waited <= (deps.waitMs ?? TRIAGE_WAIT_MS); waited += pollMs) {
      const outcome = await readJsonFile(path("result"), schema);
      if (outcome !== null) {
        await rm(path("request"), { force: true });
        await rm(path("result"), { force: true });
        return outcome;
      }
      await deps.whileWaiting?.(waited);
      await sleep(pollMs);
    }
    await rm(path("request"), { force: true });
    return null;
  } finally {
    await held?.close();
  }
}

// ---- nd ランタイムの側 ----

/** 印の行の名前。依頼の行の名前は `<置き場>/<ID>.request` なので重ならない */
const MARK_NAME = "mark";
// どの置き場の依頼も、結果の無いものを 1 行ずつ `<置き場>/<名前>\t<中身>` で出し、最後に待っている質問と承認の印の行を出す。中身は 1 行の JSON で、改行を含むものは読まない
const READ_SCRIPT = `${heldSweepScript()}
if cd "$1" 2>/dev/null; then
  for f in */*.request; do
    [ -f "$f" ] || continue
    [ -e "\${f%.request}.result" ] && continue
    printf "%s\\t" "$f"; head -c ${FILE_MAX_BYTES} "$f"; printf "\\n"
  done
fi
printf "${MARK_NAME}\\t"
${WAITING_MARK_SCRIPT}`;
const WRITE_SCRIPT = `umask 077; ${receiveFile("600")}`;

/** そのマシンのコンテナの返し 1 件 */
export type PlacedTriage = ApprovalTriage;

/** 動いているコンテナ 1 つの共有の場所を、1 回で読んだもの */
export type RelayReading = {
  readonly container_id: SessionPlace["container_id"];
  /** まだ結果の無い依頼の中身（JSON の文）。置き場ごとの、依頼の ID から引く表 */
  readonly requests: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** 待っている質問と承認の印（WAITING_MARK_SCRIPT）。前の回と違えば、増えたか減った。読めなければ null */
  readonly mark: string | null;
};

/** コンテナの中の、どの置き場の依頼と、待っている質問と承認の印も 1 回の `docker exec` で読む。期限を過ぎた預けた値も、同じ 1 回で消す。読めなければ、依頼は空・印は null */
export async function readRelay(place: SessionPlace, signal?: AbortSignal): Promise<RelayReading> {
  const result = await place.run("sh")(["-c", READ_SCRIPT, "sh", `${RELAY_ROOT}/${place.container_id}`], { timeoutMs: 30_000, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  signal?.throwIfAborted();
  const requests = new Map<string, Map<string, string>>();
  let mark: string | null = null;
  for (const line of result?.code === 0 ? result.stdout.split("\n") : []) {
    const tab = line.indexOf("\t");
    if (tab < 0 || line.length > FILE_MAX_BYTES) continue;
    const name = line.slice(0, tab);
    const text = line.slice(tab + 1);
    if (name === MARK_NAME) mark = text === "" ? null : text;
    const slash = name.indexOf("/");
    const id = REQUEST_NAME.exec(name.slice(slash + 1))?.[1];
    if (slash < 0 || id === undefined) continue;
    const dirName = name.slice(0, slash);
    requests.set(dirName, (requests.get(dirName) ?? new Map<string, string>()).set(id, text));
  }
  return { container_id: place.container_id, requests, mark };
}

/**
 * 読んだもののうち、置き場 dirName の依頼（`<依頼の ID>.request`）を、形 schema で取り出す。依頼の ID とファイルの名前が違うものと、読めないものは飛ばす。
 * コンテナの中のコマンドが共有の場所へ書いた依頼を nd ランタイムが受ける、ほかの置き場（secret-transfer-plans.ts・setting-plans.ts）も使う
 */
export function relayRequestsOf<T extends { readonly request_id: string }>(reading: RelayReading, dirName: string, schema: z.ZodType<T>): T[] {
  return [...(reading.requests.get(dirName) ?? [])].flatMap(([id, text]) => {
    try {
      const item = schema.safeParse(JSON.parse(text)).data;
      return item !== undefined && item.request_id === id ? [item] : [];
    } catch {
      return [];
    }
  });
}

/** コンテナの中のファイル path を、中身 text で置き換える（一時のファイルに書いてから移す）。中身は、引数の長さの上限に当たらないよう標準入力で渡す。書けなければ偽 */
export async function writeRelayFile(place: SessionPlace, path: string, text: string, signal?: AbortSignal): Promise<boolean> {
  const result = await place.run("sh")(["-c", WRITE_SCRIPT, "sh", path, String(Buffer.byteLength(text))], { input: text, timeoutMs: 30_000, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  return result?.code === 0;
}

/** 依頼の結果（`<依頼の ID>.result`）を、コンテナの中の共有の場所の置き場 dirName へ書き戻す。書けなければ偽 */
export async function writeRelayResult(place: SessionPlace, dirName: string, requestId: string, outcome: unknown, signal?: AbortSignal): Promise<boolean> {
  return await writeRelayFile(place, `${RELAY_ROOT}/${place.container_id}/${dirName}/${requestId}.result`, JSON.stringify(outcome), signal);
}

/** 返しでない依頼の結果を書き戻す仕事。nd ランタイムのコンテナの部分が行い、動かなければ本体が同じ実装で行う */
export type RelayResultJobs = Pick<SessionJobs, "write_relay_result">;

/** 読んだもののうち、まだ結果の無い返し */
export function triagesOf(reading: RelayReading): PlacedTriage[] {
  return relayRequestsOf(reading, TRIAGES_DIR, requestFile).map((item) => ({ ...item, container_id: reading.container_id as ApprovalTriage["container_id"] }));
}

/** 結果をコンテナの中へ書き戻す。書けなければ偽（次に読んだとき、まだ結果の無い返しとしてもう一度送る） */
export async function writeTriageOutcome(place: SessionPlace, requestId: string, outcome: TriageOutcome, signal?: AbortSignal): Promise<boolean> {
  return await writeRelayResult(place, TRIAGES_DIR, requestId, outcome, signal);
}

/** NDF で質問を取り下げる。取り下げたか、もう取り下げてあれば null、できなければ理由の文。path はクローンの場所 */
export async function retractAsk(place: SessionPlace, path: string, questionId: string, reason: string, signal?: AbortSignal): Promise<string | null> {
  const result = await place.run("ndf")(ndfAskRetractArgs(questionId, reason), { cwd: path, timeoutMs: 30_000, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  if (result === null) return "ndf を起動できなかった";
  return result.code === 0 ? null : failureOf(result).text;
}

/** コンテナの依頼の並び。1 件ずつ送り、同じ依頼を 2 回送らない */
export function createRelayQueue<T extends { readonly request_id: string }>() {
  let queue: T[] = [];
  const done = new Set<string>();
  return {
    /** 読めた依頼を足す。新しく足したものがあれば真 */
    add(found: readonly T[]): boolean {
      const added = found.filter((item) => !done.has(item.request_id) && !queue.some((q) => q.request_id === item.request_id));
      queue = [...queue, ...added];
      return added.length > 0;
    },
    /** isReplaced に当たる依頼を、今読めたもので置き換える。送るものがあれば真 */
    replace(isReplaced: (item: T) => boolean, found: readonly T[]): boolean {
      const waiting = found.filter((item) => !done.has(item.request_id));
      queue = [...queue.filter((item) => !isReplaced(item)), ...waiting];
      return waiting.length > 0;
    },
    next: (): T | null => queue[0] ?? null,
    /** 先頭から max 件まで */
    batch: (max: number): T[] => queue.slice(0, max),
    /** 結果を書き終えた依頼を外す */
    settle(item: T): void {
      done.add(item.request_id);
      queue = queue.filter((q) => q.request_id !== item.request_id);
    },
  };
}

/** 受け取った返しの並びと、送り終えたもの。同じ返しを 2 回送らない */
export function createTriageQueue() {
  const { add, batch, settle } = createRelayQueue<PlacedTriage>();
  return {
    add,
    /** 次に送るもの */
    next: (): PlacedTriage[] => batch(APPROVAL_TRIAGES_MAX),
    /** 結果を書き終えた返しを外す */
    settle: (items: readonly PlacedTriage[]): void => items.forEach(settle),
  };
}

/** 返しが指す元の依頼の、資料とリポジトリ */
type TriageOrigin = { readonly material?: Pick<ApprovalMaterial, "ask" | "brief"> | null | undefined; readonly repository: string };

/** 人へ出す質問の取り次ぎの資料が、元の質問の選択肢に当たらない選択肢を持つなら、それと使える選択肢の名前の文。当たれば null */
function unmatchedRelayText(item: PlacedTriage, askLabels: readonly string[] | null): string | null {
  if (item.action !== "escalate" || askLabels === null) return null;
  const unmatched = relayUnmatched(item.relay.options, askLabels);
  if (unmatched.length === 0) return null;
  return `元の質問の選択肢に当たらない選択肢があります（${unmatched.join("・")}）。options[].option に、使える選択肢 ${askLabels.join("・")} のどれかを書いてください`;
}

/** 断られた取り次ぎの資料の直し方。当たるものをすべて並べ、直しては断られることを繰り返させない。分からなければ null */
function relayFixText(item: PlacedTriage, askLabels: readonly string[] | null, gate: ApprovalGate | null, origin: TriageOrigin | undefined): string | null {
  if (item.action !== "escalate") return null;
  const missing = relayMissing(item.relay, origin?.material ?? null, origin?.repository ?? "");
  const texts = [
    unmatchedRelayText(item, askLabels),
    gate === null ? null : mockProblem(gate, item.relay),
    missing.length === 0 ? null : `次の項目が抜けています: ${missing.join("・")}。足してから、もう一度出してください。元の依頼は変わっていません`,
  ].filter((text) => text !== null);
  return texts.length === 0 ? null : texts.join("\n");
}

/**
 * サーバーの結果を、コンテナへ書く結果にする。取り下げを受けたら、NDF で取り下げられたかを結果にする。
 * issue は依頼の Issue（`owner/name#番号`。分からなければ null）で、コマンドが捌きの控えに書く。
 * askLabels は依頼の元の質問の選択肢の名前（質問でなければ null）で、取り次ぎの資料が断られたときに使える選択肢を添える。
 * gate は依頼の区分（依頼が分からなければ null）で、要求の承認がモックのリンクが無くて断られたときに直し方を添える（#1698・#2560）。
 * origin は元の依頼（分からなければ undefined）で、書き直しに抜けた項目の名前を添えるのに使う（#3880）
 */
export async function outcomeOf(
  item: PlacedTriage,
  result: ApprovalTriageResult | undefined,
  retract: (questionId: string, reason: string) => Promise<string | null>,
  issue: string | null = null,
  askLabels: readonly string[] | null = null,
  gate: ApprovalGate | null = null,
  origin?: TriageOrigin,
): Promise<TriageOutcome> {
  if (result === undefined) return { result: "failed", text: "サーバーの応答に結果が無かった" };
  if (result.result === "refused") {
    const text = result.reason === "item_invalid" ? relayFixText(item, askLabels, gate, origin) : null;
    return text === null ? result : { ...result, text };
  }
  // 結果のファイルの形は変えず、待たせている依頼も断りとして書く（#3493）
  if (result.result === "held") return { result: "refused", status: 409, reason: result.reason, text: heldTriageText(result.reason) };
  if (item.action !== "withdraw" || result.question_id === null) return { result: "recorded", issue };
  const problem = await retract(result.question_id, item.reason);
  return problem === null ? { result: "recorded", issue } : { result: "failed", text: problem };
}
