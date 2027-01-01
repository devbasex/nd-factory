import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { SecretTransferPlanOutcome } from "@nd-factory/contracts/machine-endpoint";
import { SECRET_PLAN_NOTE_MAX, SECRET_TRANSFER_ENTRIES_MAX, type SecretTransferPlanEntry, secretTransferPlanEntry } from "@nd-factory/contracts/rows/local";
import { secretDelivery, secretName } from "@nd-factory/contracts/rows/secrets";
import { type FoundCandidates, foundCandidatesShape, SECRET_CANDIDATES_MAX, SECRET_SOURCES, type SecretCandidate } from "@nd-factory/contracts/secret-sources";
import { idOf } from "@nd-factory/contracts/ids";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { z } from "zod";
import { createRelayQueue, NOT_DELIVERED, type RelayReading, type RelayResultJobs, relayRequestsOf, relayAndWait, type RelayWait } from "./approval-triages.ts";
import { RELAY_ROOT } from "./collect.ts";
import { containerPlace } from "./hook.ts";
import type { Io } from "./io.ts";
import { readJsonFile } from "./questions.ts";
import { writeFileAtomic } from "./state.ts";

// 相談しながら送る（docs/nd-factory/secret-transfer.md の「相談しながら送る」）。「ndf-home」のセッションの中の `nd-secret-transfer` は、
// 候補を読むこと（scan・candidates）と、送るものを出すこと（plan）だけができ、値を扱う下位のコマンドを持たない。ミッションのセッションでは、plan がその場で転送を始める。コンテナはマシンの鍵を持たないので、
// nd-approvals の返しと同じく共有の場所（`/nd-relay/<コンテナ>/secret-transfers/`）へ依頼を書き、nd ランタイムが PC で探して API へ送り、結果を書き戻す。
// 候補は名前・種類・場所・大きさ・推す扱いだけで、値はどこにも読まない。「ndf-home」のセッションでなければ、API が断り、候補を返さない

const PLANS_DIR = "secret-transfers";
/** 最後に探した候補の控え（コンテナの中）。candidates と plan が読む */
const LAST_CANDIDATES = "last-candidates.json";

/** 依頼のファイル。scan は探す、plan は案を出す */
const requestFile = z.discriminatedUnion("action", [
  z.strictObject({ request_id: z.uuid(), action: z.literal("scan") }),
  z.strictObject({ request_id: z.uuid(), action: z.literal("plan"), entries: z.array(secretTransferPlanEntry).min(1).max(SECRET_TRANSFER_ENTRIES_MAX) }),
]);
type SecretPlanRequest = z.infer<typeof requestFile>;
/** そのマシンのコンテナの依頼 1 件 */
export type PlacedSecretPlan = SecretPlanRequest & { readonly container_id: string };

/**
 * 結果のファイル。scanned は探した候補、planned は確定を待つ案を受けた、transferred は転送を始めた、refused は API か nd ランタイムが断った（scan_first は、先に探していない。index は断られた行の番号）、failed は送れなかった
 */
const resultFile = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("scanned"), ...foundCandidatesShape }),
  z.strictObject({ result: z.enum(["planned", "transferred"]) }),
  z.strictObject({ result: z.literal("refused"), reason: z.string(), index: z.int().min(0).optional() }),
  z.strictObject({ result: z.literal("failed"), text: z.string().max(2_000) }),
]);
export type SecretPlanOutcome = z.infer<typeof resultFile>;

/** 最後に探した候補の控え。前の版の控えは候補の一覧だけで、切った数を持たない */
const lastCandidatesFile = z.union([z.strictObject(foundCandidatesShape), foundCandidatesShape.candidates.transform((candidates): FoundCandidates => ({ candidates }))]);

// ---- コンテナの中のコマンド ----

const USAGE = `使い方:
  nd-secret-transfer scan
      このセッションが動いている PC の、決めた場所から認証情報の候補を探して出す（名前・種類・場所・大きさ・推す扱い。値は出さない）
  nd-secret-transfer candidates
      最後に探した候補を、もう一度出す
  nd-secret-transfer plan --file <案の JSON>
      選んだ候補をシークレットに登録する。ミッションのセッションでは、確定を待たずにすぐ PC が値を読んで登録する。
      ほかの「ndf-home」のセッションでは案になり、利用者がブラウザーの「PC から転送」で読んで確定したときだけ送る。
      案の JSON は {"entries": [{"candidate": <候補の番号>, "note": <理由の 1 文>, "name"?: <登録する名前>,
      "delivery"?: "ask" | "always", "project_ids"?: [<渡すプロジェクトの ID>], "team_id"?: <チームの置き場の ID>, "replace"?: <同じ名前を置き換えるか>}]}。
      project_ids には、利用者が見られるどのプロジェクトも書ける（team_id を書いた行では、そのチームのプロジェクト）。省くと、プロジェクトのセッションには渡らない。
      指せるのは推す扱いが copy の候補だけ。ツールの名前でも置き換えでもない行では、note がシークレットの用途になる。1 行でも断られたら何も送らない
使えるのは「ndf-home」のセッションだけです。値（token・パスワード・確認コード）を会話に貼るよう利用者に頼まないでください。
パスワードと確認コードが要るログインは、このセッションのターミナルで利用者に打ってもらいます`;

/** 案のファイルの行。省いた欄は候補の値を使う */
const planInput = z.strictObject({
  entries: z
    .array(
      z.strictObject({
        candidate: z.int().min(0).max(SECRET_CANDIDATES_MAX - 1),
        note: z.string().min(1).max(SECRET_PLAN_NOTE_MAX),
        name: secretName.optional(),
        delivery: secretDelivery.optional(),
        project_ids: z.array(idOf("prj")).max(100).optional(),
        team_id: idOf("team").optional(),
        replace: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(SECRET_TRANSFER_ENTRIES_MAX),
});

/** 案のファイルを、最後に探した候補で送る形にする。合わなければ、直す所の文 */
export function planEntriesOf(raw: unknown, candidates: readonly SecretCandidate[]): SecretTransferPlanEntry[] | string {
  const parsed = planInput.safeParse(raw);
  if (!parsed.success) return `案の形が違います: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("、")}`;
  const entries: SecretTransferPlanEntry[] = [];
  for (const [i, line] of parsed.data.entries.entries()) {
    const candidate = candidates[line.candidate];
    if (candidate === undefined || candidate.advice !== "copy" || candidate.name === null) return `entries[${i}].candidate: 推す扱いが copy の候補の番号を指してください`;
    entries.push({
      candidate: line.candidate,
      holder: line.team_id === undefined ? "user" : "team",
      team_id: line.team_id ?? null,
      name: line.name ?? candidate.name,
      project_ids: line.project_ids ?? [],
      delivery: line.delivery ?? candidate.delivery,
      replace: line.replace ?? false,
      note: line.note,
    });
  }
  return entries;
}

/** 候補を 1 行ずつ出す。値は持たないので出しようがない。上限で切ったら、残りの数と全部を見る方法を添える */
function candidateLines({ candidates, candidates_rest: remaining }: FoundCandidates): string[] {
  if (candidates.length === 0) return ["候補は見つかりませんでした"];
  const lines = candidates.map((c, i) => [String(i), c.advice, c.name ?? `(${c.tool ?? "名前なし"})`, c.kind, c.location, c.bytes === null ? "-" : `${c.bytes}B`, c.reason, c.selected ? "推す" : "-"].join("\t"));
  return remaining === undefined ? lines : [...lines, `候補はほかに ${remaining} 件あります。全部は、利用者が PC で、探す場所（${SECRET_SOURCES.map(({ path }) => path).join("・")}）を開くと見られます。中身には値があるので、会話に貼るよう頼まないでください`];
}

const SCAN_FIRST = "nd ランタイムが、このセッションで探した候補を持っていません。先に nd-secret-transfer scan を打ってください";
const REFUSAL_TEXTS: Readonly<Record<string, string>> = {
  not_solo: "このセッションは「ndf-home」のセッションではないので、PC の認証情報を扱えません",
  not_found: "このセッションが動いていると、サーバーで確かめられませんでした",
  not_copyable: "案が、推す扱いが copy でない候補を指しています。nd-secret-transfer scan でもう一度探してください",
  scan_first: SCAN_FIRST,
  runtime_outdated: "この PC の nd ランタイムが転送を扱えません。更新するよう利用者に伝えてください",
  role_insufficient: "利用者がチームの持ち主ではないので、チームの置き場に登録できません",
  name_taken: "同じ名前のシークレットがあります。置き換えるなら replace を true に、別に登録するなら name を変えてください",
  name_not_allowed: "シークレットに登録できない名前です",
  cloud_key_not_allowed: "長く使えるクラウドのキーは登録できません",
  description_looks_secret: "note に秘密の値の形の文字があります。値を書かずに用途だけを書いてください",
};
/** 断られた理由の文。index があれば、どの行かを付ける。行の not_found は、置き場か渡すプロジェクトのもの */
function refusalText({ reason, index }: Extract<SecretPlanOutcome, { result: "refused" }>): string {
  const text = index !== undefined && reason === "not_found" ? "置き場か渡すプロジェクトが見つからないか、利用者が登録できません" : (REFUSAL_TEXTS[reason] ?? `サーバーが断りました（${reason}）`);
  return index === undefined ? text : `entries[${index}]: ${text}。何も送っていません`;
}

type PlanCommandDeps = RelayWait & { relayRoot?: string };
type PlanIo = Pick<Io, "out" | "err">;

/** 理由を出して、終了コードを返す */
function quit(io: PlanIo, code: 1 | 2, ...lines: readonly string[]): number {
  for (const line of lines) io.err(line);
  return code;
}

type PlanCall = { readonly action: "scan" } | { readonly action: "candidates" } | { readonly action: "plan"; readonly file: string };

/** 打たれた引数。形が違えば、出す文 */
function callOf([action, ...rest]: readonly string[]): PlanCall | { readonly problems: readonly string[] } {
  let file: string | undefined;
  try {
    file = parseArgs({ args: rest, options: { file: { type: "string" } }, strict: true }).values.file;
  } catch (error) {
    return { problems: [error instanceof Error ? error.message : String(error), USAGE] };
  }
  if (action === "plan" && file !== undefined) return { action, file };
  if ((action === "scan" || action === "candidates") && file === undefined) return { action };
  return { problems: [USAGE] };
}

/** 案のファイルを、最後に探した候補で依頼にする。作れなければ、理由を出した終了コード */
async function planRequestOf(file: string, candidates: readonly SecretCandidate[], io: PlanIo): Promise<SecretPlanRequest | number> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return quit(io, 2, `案 ${file} を JSON として読めません`);
  }
  const entries = planEntriesOf(raw, candidates);
  return typeof entries === "string" ? quit(io, 2, entries) : { request_id: newIdempotencyKey(createClock()), action: "plan", entries };
}

/** 書き戻された結果を出し、終了コードを返す。探した候補は lastPath に控える */
async function showOutcome(outcome: SecretPlanOutcome, lastPath: string, io: PlanIo): Promise<number> {
  switch (outcome.result) {
    case "scanned": {
      const { result: _, ...found } = outcome;
      await writeFileAtomic(lastPath, JSON.stringify(found), 0o600);
      io.out("番号\t推す扱い\t名前\t種類\t場所\t大きさ\t理由\t初めに選ぶか");
      for (const line of candidateLines(found)) io.out(line);
      io.out("値（token・パスワード・確認コード）を会話に貼るよう利用者に頼まないでください。送るものは nd-secret-transfer plan --file <案の JSON> で出します（nd-secret-transfer --help）");
      return 0;
    }
    case "planned":
      io.out("案を出しました。利用者に、ブラウザーの「設定 > アカウント > シークレット > PC から転送」で案を読んで確定するよう伝えてください。確定するまで何も送りません");
      return 0;
    case "transferred":
      io.out("転送を始めました。この PC が値を読んで登録します。登録できたかは、ブラウザーの「設定 > アカウント > シークレット > PC から転送」で行ごとに見られます");
      return 0;
    case "refused":
      return quit(io, 1, refusalText(outcome));
    case "failed":
      return quit(io, 1, `送れませんでした: ${outcome.text}`);
  }
}

/**
 * `nd-secret-transfer scan|candidates|plan`。
 * 終了コード: 0 できた・1 断られたか届かなかった・2 引数の誤り
 */
export async function ndSecretTransferCommand(args: readonly string[], io: Io, deps: PlanCommandDeps = {}): Promise<number> {
  const call = callOf(args);
  if ("problems" in call) return quit(io, 2, ...call.problems);
  const place = await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT);
  if (place === null) return quit(io, 1, "nd-secret-transfer は、「ndf-home」のセッションのコンテナの中で実行します");
  const dir = join(place.dir, PLANS_DIR);
  const lastPath = join(dir, LAST_CANDIDATES);
  let request: SecretPlanRequest | number;
  if (call.action === "scan") request = { request_id: newIdempotencyKey(createClock()), action: "scan" };
  else {
    const found = await readJsonFile(lastPath, lastCandidatesFile);
    if (found === null) return quit(io, 1, SCAN_FIRST);
    if (call.action === "candidates") {
      for (const line of candidateLines(found)) io.out(line);
      return 0;
    }
    request = await planRequestOf(call.file, found.candidates, io);
  }
  if (typeof request === "number") return request;
  const outcome = await relayAndWait(dir, request, resultFile, deps);
  return outcome === null ? quit(io, 1, NOT_DELIVERED) : await showOutcome(outcome, lastPath, io);
}

// ---- nd ランタイムの側 ----

/** 読んだもののうち、まだ結果の無い依頼 */
export function secretPlanRequestsOf(reading: RelayReading): PlacedSecretPlan[] {
  return relayRequestsOf(reading, PLANS_DIR, requestFile).map((item) => ({ ...item, container_id: reading.container_id }));
}

/** 結果をコンテナの中へ書き戻す。書けなければ偽 */
export async function writeSecretPlanOutcome(jobs: RelayResultJobs, sessionId: string, requestId: string, outcome: SecretPlanOutcome): Promise<boolean> {
  return await jobs.write_relay_result({ session_id: sessionId, dir: PLANS_DIR, request_id: requestId, outcome });
}

/** API へ送る 1 回。session_id はコンテナ（セッション）の ID */
export type PlanSend = FoundCandidates & { readonly session_id: string; readonly entries: readonly SecretTransferPlanEntry[] };

/**
 * 依頼の並びと、コンテナごとに最後に探した候補（メモリ）。案は nd ランタイムが PC で探した候補にだけ当て、コンテナが書いた候補を使わない。
 * 同じ依頼を 2 回送らない
 */
export function createSecretPlanQueue(scan: () => Promise<FoundCandidates>) {
  const scanned = new Map<string, FoundCandidates>();
  return {
    ...createRelayQueue<PlacedSecretPlan>(),
    /**
     * 依頼 1 件の送るもの。探す依頼は、ここで PC の決めた場所を読む。案の依頼で、そのコンテナで探した候補が無ければ、送らずに断る結果
     */
    async prepare(item: PlacedSecretPlan): Promise<{ readonly send: PlanSend; readonly found: FoundCandidates } | { readonly outcome: SecretPlanOutcome }> {
      if (item.action === "scan") {
        const found = await scan();
        return { send: { session_id: item.container_id, ...found, entries: [] }, found };
      }
      const found = scanned.get(item.container_id);
      if (found === undefined) return { outcome: { result: "refused", reason: "scan_first" } };
      return { send: { session_id: item.container_id, ...found, entries: item.entries }, found };
    },
    /** API の結果をコンテナへ書く結果にする。探した候補は、受けられたときだけ覚える */
    outcomeOf(item: PlacedSecretPlan, found: FoundCandidates, result: SecretTransferPlanOutcome): SecretPlanOutcome {
      if (result.result === "refused") return result;
      if (result.result === "transferred") return { result: "transferred" };
      if (item.action === "plan") return { result: "planned" };
      scanned.set(item.container_id, found);
      return { result: "scanned", ...found };
    },
  };
}
