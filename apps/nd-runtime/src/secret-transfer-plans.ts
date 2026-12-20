import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SECRET_PLAN_REFUSALS, type SecretTransferPlanOutcome } from "@nd-factory/contracts/machine-endpoint";
import { SECRET_PLAN_NOTE_MAX, SECRET_TRANSFER_ENTRIES_MAX, type SecretTransferPlanEntry, secretTransferPlanEntry } from "@nd-factory/contracts/rows/local";
import { secretDelivery, secretName } from "@nd-factory/contracts/rows/secrets";
import { SECRET_CANDIDATES_MAX, type SecretCandidate, secretCandidate } from "@nd-factory/contracts/secret-sources";
import { idOf } from "@nd-factory/contracts/ids";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { z } from "zod";
import { NOT_DELIVERED, readRelayRequests, relayAndWait, type RelayWait, writeRelayResult } from "./approval-triages.ts";
import { RELAY_ROOT } from "./collect.ts";
import { containerPlace } from "./hook.ts";
import type { Io } from "./io.ts";
import { readJsonFile } from "./questions.ts";
import type { SessionPlace } from "./session-approvals.ts";
import { writeFileAtomic } from "./state.ts";

// 相談しながら送る（docs/nd-factory/secret-transfer.md の「相談しながら送る」）。「ndf-home」のセッションの中の `nd-secret-transfer` は、
// 候補を読むこと（scan・candidates）と案を書くこと（plan）だけができ、確定と値を扱う下位のコマンドを持たない。コンテナはマシンの鍵を持たないので、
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
 * 結果のファイル。scanned は探した候補、planned は案を受けた、refused は API か nd ランタイムが断った（scan_first は、先に探していない）、failed は送れなかった
 */
const resultFile = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("scanned"), candidates: z.array(secretCandidate).max(SECRET_CANDIDATES_MAX) }),
  z.strictObject({ result: z.literal("planned") }),
  z.strictObject({ result: z.literal("refused"), reason: z.enum([...SECRET_PLAN_REFUSALS, "scan_first"]) }),
  z.strictObject({ result: z.literal("failed"), text: z.string().max(2_000) }),
]);
export type SecretPlanOutcome = z.infer<typeof resultFile>;

// ---- コンテナの中のコマンド ----

const USAGE = `使い方:
  nd-secret-transfer scan
      このセッションが動いている PC の、決めた場所から認証情報の候補を探して出す（名前・種類・場所・大きさ・推す扱い。値は出さない）
  nd-secret-transfer candidates
      最後に探した候補を、もう一度出す
  nd-secret-transfer plan --file <案の JSON>
      転送の案を出す。案は {"entries": [{"candidate": <候補の番号>, "note": <理由の 1 文>, "name"?: <登録する名前>,
      "delivery"?: "ask" | "always", "project_ids"?: [<渡すプロジェクトの ID>], "team_id"?: <チームの置き場の ID>, "replace"?: <同じ名前を置き換えるか>}]}。
      指せるのは推す扱いが copy の候補だけ。案は何も送らない。利用者がブラウザーの「PC から転送」で案を読んで確定したときだけ、PC が値を送る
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

/** 候補を 1 行ずつ出す。値は持たないので出しようがない */
function candidateLines(candidates: readonly SecretCandidate[]): string[] {
  if (candidates.length === 0) return ["候補は見つかりませんでした"];
  return candidates.map((c, i) => [String(i), c.advice, c.name ?? `(${c.tool ?? "名前なし"})`, c.kind, c.location, c.bytes === null ? "-" : `${c.bytes}B`, c.reason, c.selected ? "推す" : "-"].join("\t"));
}

const REFUSAL_TEXTS: Readonly<Record<Extract<SecretPlanOutcome, { result: "refused" }>["reason"], string>> = {
  not_solo: "このセッションは「ndf-home」のセッションではないので、PC の認証情報を扱えません",
  not_found: "このセッションが動いていると、サーバーで確かめられませんでした",
  not_copyable: "案が、推す扱いが copy でない候補を指しています。nd-secret-transfer scan でもう一度探してください",
  scan_first: "nd ランタイムが、このセッションで探した候補を持っていません。先に nd-secret-transfer scan を打ってください",
};

type PlanCommandDeps = RelayWait & { relayRoot?: string };

/**
 * `nd-secret-transfer scan|candidates|plan`。
 * 終了コード: 0 できた・1 断られたか届かなかった・2 引数の誤り
 */
export async function ndSecretTransferCommand(args: readonly string[], io: Io, deps: PlanCommandDeps = {}): Promise<number> {
  const [action, ...rest] = args;
  let file: string | undefined;
  try {
    file = parseArgs({ args: rest, options: { file: { type: "string" } }, strict: true }).values.file;
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    io.err(USAGE);
    return 2;
  }
  if ((action !== "scan" && action !== "candidates" && action !== "plan") || (action === "plan") !== (file !== undefined)) {
    io.err(USAGE);
    return 2;
  }
  const place = await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT);
  if (place === null) {
    io.err("nd-secret-transfer は、「ndf-home」のセッションのコンテナの中で実行します");
    return 1;
  }
  const dir = join(place.dir, PLANS_DIR);
  const lastPath = join(dir, LAST_CANDIDATES);
  const last = async (): Promise<SecretCandidate[] | null> => await readJsonFile(lastPath, z.array(secretCandidate).max(SECRET_CANDIDATES_MAX));
  if (action === "candidates") {
    const candidates = await last();
    if (candidates === null) {
      io.err(REFUSAL_TEXTS.scan_first);
      return 1;
    }
    for (const line of candidateLines(candidates)) io.out(line);
    return 0;
  }
  let item: SecretPlanRequest;
  if (action === "scan") item = { request_id: newIdempotencyKey(createClock()), action: "scan" };
  else {
    const candidates = await last();
    if (candidates === null) {
      io.err(REFUSAL_TEXTS.scan_first);
      return 1;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(file as string, "utf8"));
    } catch {
      io.err(`案 ${String(file)} を JSON として読めません`);
      return 2;
    }
    const entries = planEntriesOf(raw, candidates);
    if (typeof entries === "string") {
      io.err(entries);
      return 2;
    }
    item = { request_id: newIdempotencyKey(createClock()), action: "plan", entries };
  }
  const outcome = await relayAndWait(dir, item, resultFile, deps);
  if (outcome === null) {
    io.err(NOT_DELIVERED);
    return 1;
  }
  switch (outcome.result) {
    case "scanned":
      await writeFileAtomic(lastPath, JSON.stringify(outcome.candidates), 0o600);
      io.out("番号\t推す扱い\t名前\t種類\t場所\t大きさ\t理由\t初めに選ぶか");
      for (const line of candidateLines(outcome.candidates)) io.out(line);
      io.out("値（token・パスワード・確認コード）を会話に貼るよう利用者に頼まないでください。案は nd-secret-transfer plan --file <案の JSON> で出します（nd-secret-transfer --help）");
      return 0;
    case "planned":
      io.out("案を出しました。利用者に、ブラウザーの「設定 > アカウント > シークレット > PC から転送」で案を読んで確定するよう伝えてください。確定するまで何も送りません");
      return 0;
    case "refused":
      io.err(REFUSAL_TEXTS[outcome.reason]);
      return 1;
    case "failed":
      io.err(`送れませんでした: ${outcome.text}`);
      return 1;
  }
}

// ---- nd ランタイムの側 ----

/** コンテナの中の、まだ結果の無い依頼。読めなければ空 */
export async function readSecretPlanRequests(place: SessionPlace, signal?: AbortSignal): Promise<PlacedSecretPlan[]> {
  return (await readRelayRequests(place, PLANS_DIR, requestFile, signal)).map((item) => ({ ...item, container_id: place.container_id }));
}

/** 結果をコンテナの中へ書き戻す。書けなければ偽 */
export async function writeSecretPlanOutcome(place: SessionPlace, requestId: string, outcome: SecretPlanOutcome, signal?: AbortSignal): Promise<boolean> {
  return await writeRelayResult(place, PLANS_DIR, requestId, outcome, signal);
}

/** API へ送る 1 回。session_id はコンテナ（セッション）の ID */
export type PlanSend = { readonly session_id: string; readonly candidates: readonly SecretCandidate[]; readonly entries: readonly SecretTransferPlanEntry[] };

/**
 * 依頼の並びと、コンテナごとに最後に探した候補（メモリ）。案は nd ランタイムが PC で探した候補にだけ当て、コンテナが書いた候補を使わない。
 * 同じ依頼を 2 回送らない
 */
export function createSecretPlanQueue(scan: () => Promise<SecretCandidate[]>) {
  let queue: PlacedSecretPlan[] = [];
  const done = new Set<string>();
  const scanned = new Map<string, SecretCandidate[]>();
  return {
    /** 読めた依頼を足す。新しく足したものがあれば真 */
    add(found: readonly PlacedSecretPlan[]): boolean {
      const added = found.filter((item) => !done.has(item.request_id) && !queue.some((q) => q.request_id === item.request_id));
      queue = [...queue, ...added];
      return added.length > 0;
    },
    next: (): PlacedSecretPlan | null => queue[0] ?? null,
    /**
     * 依頼 1 件の送るもの。探す依頼は、ここで PC の決めた場所を読む。案の依頼で、そのコンテナで探した候補が無ければ、送らずに断る結果
     */
    async prepare(item: PlacedSecretPlan): Promise<{ readonly send: PlanSend; readonly candidates: SecretCandidate[] } | { readonly outcome: SecretPlanOutcome }> {
      if (item.action === "scan") {
        const candidates = await scan();
        return { send: { session_id: item.container_id, candidates, entries: [] }, candidates };
      }
      const candidates = scanned.get(item.container_id);
      if (candidates === undefined) return { outcome: { result: "refused", reason: "scan_first" } };
      return { send: { session_id: item.container_id, candidates, entries: item.entries }, candidates };
    },
    /** API の結果をコンテナへ書く結果にする。探した候補は、受けられたときだけ覚える */
    outcomeOf(item: PlacedSecretPlan, candidates: SecretCandidate[], result: SecretTransferPlanOutcome): SecretPlanOutcome {
      if (result.result === "refused") return { result: "refused", reason: result.reason };
      if (item.action === "plan") return { result: "planned" };
      scanned.set(item.container_id, candidates);
      return { result: "scanned", candidates };
    },
    /** 結果を書き終えた依頼を外す */
    settle(item: PlacedSecretPlan): void {
      done.add(item.request_id);
      queue = queue.filter((q) => q.request_id !== item.request_id);
    },
  };
}
