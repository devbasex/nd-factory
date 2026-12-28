import { join } from "node:path";
import type { QueueAddResult, QueueAddWanted } from "@nd-factory/contracts/machine-endpoint";
import { sameOrder } from "@nd-factory/contracts/queue-order";
import { QUEUE_REASON_MAX } from "@nd-factory/contracts/rows/local";
import type { SessionJobParams, SessionJobResult } from "@nd-factory/contracts/runtime-channel";
import type { PlanFacts } from "@nd-factory/contracts/runtime-channel/queues";
import { z } from "zod";
import { cut } from "./approvals.ts";
import { askSupervisor, type NdfCommandResult, readPlanFacts, runOnce } from "./ndf-runs.ts";
import { type Clone, hasLeft, type OwnIssuesDeps, readAccount, readClones } from "./own-issues.ts";
import { createSerialResults, type SerialResults } from "./serial-results.ts";
import type { SessionPlace } from "./session-approvals.ts";
import { readFlowingIssues } from "./session-queues.ts";
import { readTextOrNull, writeFileAtomic } from "./state.ts";

// 計画に無い自分の Issue / チケットを、計画に入れる（#2615。docs/nd-factory/detail/own-issues.md の「計画に入れる」）。
// `ndf supervisor --ask` は次の判断で反映されるので、打った後は、計画に現れるか断られるまで結果を返さずに待つ。頼みは結果を返すまで毎回届くので、届くたびに見直す。
// 打つ前に状態ディレクトリへ残し、起動し直しても同じ頼みを 2 回打たない

const FILE = "queue-adds.json";
/** 残す記録の数。1 台のセッションの頼みの上限より多く取る */
const RECORDS_MAX = 200;
/** 打った後に、計画に現れるのを待つ長さ（ミリ秒） */
const APPEAR_WAIT_MS = 60 * 60_000;
/** NDF の記録の時刻は秒までなので、打つ直前の時刻と比べるときに見込む差（ミリ秒） */
const SECOND_MS = 1_000;

type Outcome = Pick<QueueAddResult, "state" | "text">;
const APPLIED: Outcome = { state: "applied", text: null };
const failed = (text: string): Outcome => ({ state: "failed", text: cut(text, QUEUE_REASON_MAX) });

/** 打った頼み。outcome は決まった結果で、まだ待っていれば無い */
const recordSchema = z.object({ add_id: z.string(), at: z.number(), outcome: z.object({ state: z.enum(["applied", "failed"]), text: z.string().nullable() }).optional() });
type AddRecord = z.infer<typeof recordSchema>;
export const recordsFile = z.object({ records: z.array(recordSchema) });

/** 断る理由の文。`gh` の文は載せない */
const ACCOUNT_PROBLEMS = {
  signed_out: "セッションの gh が GitHub にログインしていない",
  account_mismatch: "セッションの gh のアカウントが、nd-factory につないだ GitHub のアカウントと違う",
  unreachable: "GitHub に届かない",
} as const;

export type QueueAddsDeps = OwnIssuesDeps & {
  /** 状態ディレクトリ */
  readonly dir: string;
  /** NDF へ打った。次の間隔を待たずに計画を読む */
  readonly onAsked: () => void;
  readonly onDone: () => void;
};

const askText = (number: number): string => `#${number} を流す`;

/** 打たずに断る理由。打ってよければ null */
function refusalOf({ github, tracker, how }: QueueAddWanted, clone: Clone, plan: PlanFacts): string | null {
  if ((clone.tracker?.kind ?? "github") !== tracker) return `${github} のチケットの管理先が、頼んだときと違う`;
  const planned = plan.repos.get(clone.path);
  if (how.kind === "run_once") return planned === undefined || planned.leaving ? null : `${github} は計画にある。計画に入れて流す`;
  if (hasLeft(clone, plan)) return `${github} は計画から外れている。この Issue だけを実行する`;
  // 要望を送ると、NDF はリポジトリごと計画に加え、頼んでいない Issue まで流れ始める
  return planned === undefined ? `${github} が計画に無い。リポジトリを計画に加えてから入れる` : null;
}

/** 落とした位置に並べた、順番待ちの名前の並び。before が無くなっていれば先頭、null なら末尾 */
function placed(queued: readonly string[], name: string, before: string | null): string[] {
  const rest = queued.filter((one) => one !== name);
  const index = before === null ? rest.length : Math.max(0, rest.indexOf(before));
  return [...rest.slice(0, index), name, ...rest.slice(index)];
}

type Order = Extract<SessionJobResult<"settle_queue_add">, { state: "order" }>;

/** 計画に現れた項目を、落とした位置へ動かす並び。動かさなくてよければ、受けたことにする */
function placing({ number, how }: QueueAddWanted, path: string, queued: readonly string[], isLate: boolean): Order | Outcome {
  const name = `#${number}`;
  if (how.kind !== "plan" || !queued.includes(name)) return APPLIED;
  const names = placed(queued, name, how.before);
  return sameOrder(names, queued) ? APPLIED : { state: "order", path, names, isLate };
}

/** 仕事 `check_queue_add` の実装。計画に入れてよいかを確かめ、もう計画にあれば位置だけを決める */
export async function checkQueueAdd({ add, now }: SessionJobParams<"check_queue_add">, place: SessionPlace, signal?: AbortSignal): Promise<SessionJobResult<"check_queue_add">> {
  const clone = (await readClones(place, [add.github], signal))?.get(add.github.toLowerCase());
  if (clone === undefined) return failed(`コンテナに origin が ${add.github} のクローンが無い`);
  const account = await readAccount(place, add.github_user_ids, signal);
  if (typeof account === "string") return failed(account in ACCOUNT_PROBLEMS ? ACCOUNT_PROBLEMS[account as keyof typeof ACCOUNT_PROBLEMS] : "GitHub のアカウントを確かめられない");
  const plan = await readPlanFacts(place.run("ndf"), clone.path, now, signal);
  if (plan === null) return failed("NDF の計画を読めない");
  const refusal = refusalOf(add, clone, plan);
  if (refusal !== null) return failed(refusal);
  const planned = plan.repos.get(clone.path);
  if (add.how.kind === "plan" && planned?.numbers.has(add.number) === true) return placing(add, clone.path, planned.queued, false);
  return { state: "ask", path: clone.path };
}

/** 仕事 `give_queue_add` の実装。NDF へ 1 回だけ頼む */
export async function giveQueueAdd({ add, path }: SessionJobParams<"give_queue_add">, place: SessionPlace, signal?: AbortSignal): Promise<NdfCommandResult> {
  const ndf = place.run("ndf");
  return add.how.kind === "run_once" ? await runOnce(ndf, path, add.number, signal) : await askSupervisor(ndf, path, askText(add.number), signal);
}

/** 流し始める途中で止まったか、始まったかが分からない。もう一度打たずに、流れているかだけを見る */
async function settleRun({ number }: QueueAddWanted, place: SessionPlace, path: string): Promise<Outcome | null> {
  const flowing = await readFlowingIssues(place.run("sh"), path);
  if (flowing === null) return null;
  return flowing.has(number) ? APPLIED : failed("流し始めたかを確かめられない。進捗に無ければ、もう一度実行する");
}

/** 頼んだ後に覚えた計画から決める。まだ決まらなければ null */
function settlePlan({ add, asked_at, now, plan }: SessionJobParams<"settle_queue_add">, path: string): Outcome | Order | null {
  const isLate = now - asked_at >= APPEAR_WAIT_MS;
  if (plan !== null && plan.at > asked_at) {
    const planned = plan.repos.get(path);
    if (planned?.numbers.has(add.number) === true) return placing(add, path, planned.queued, isLate);
    const wish = plan.wishes.findLast(({ repo, text, at }) => repo === path && text === askText(add.number) && Date.parse(at) >= asked_at - SECOND_MS);
    if (wish !== undefined) return wish.refused ? failed(wish.reasons.join("。") || "NDF が断った") : APPLIED;
  }
  return isLate ? failed("NDF へ送ったが、1 時間たっても計画に現れない。計画が止まっていないかを確かめる") : null;
}

/** 仕事 `settle_queue_add` の実装。何も打たず、頼んだものが計画に現れたか、流れているかを見直す */
export async function settleQueueAdd(params: SessionJobParams<"settle_queue_add">, place: SessionPlace, signal?: AbortSignal): Promise<SessionJobResult<"settle_queue_add">> {
  const { add } = params;
  const clone = (await readClones(place, [add.github], signal))?.get(add.github.toLowerCase());
  if (clone === undefined) return { state: "wait" };
  return (add.how.kind === "run_once" ? await settleRun(add, place, clone.path) : settlePlan(params, clone.path)) ?? { state: "wait" };
}

const outcomeOf = ({ state, text }: NdfCommandResult): Outcome | null => (state === "ok" ? APPLIED : state === "unknown" ? null : failed(text ?? "ndf が受けなかった"));

/** 打ったことの記録と、同じ頼みを 2 回打たない判断は本体が持ち、読むことと打つことは仕事に頼む */
export function createQueueAdder(deps: QueueAddsDeps): SerialResults<QueueAddWanted, QueueAddResult> {
  const { jobs, signal, nowMs } = deps;
  const file = join(deps.dir, FILE);

  const readRecords = async (): Promise<AddRecord[]> => {
    const text = await readTextOrNull(file);
    return text === null ? [] : recordsFile.parse(JSON.parse(text)).records;
  };
  /** 書けなければ投げ、打たない。打ったことを残せないと、起動し直したときにもう一度打つ */
  const writeRecord = async (record: AddRecord): Promise<void> => {
    const rest = (await readRecords()).filter(({ add_id }) => add_id !== record.add_id);
    await writeFileAtomic(file, `${JSON.stringify({ records: [...rest, record].slice(-RECORDS_MAX) })}\n`, 0o600);
  };

  /** 決めた位置へ動かす。NDF が受けたか分からなければ、次に届いたときに計画を見て試し直す */
  const order = async ({ session_id }: QueueAddWanted, { path, names, isLate }: Order): Promise<Outcome | null> => {
    const { state } = await jobs.order_queue({ session_id, path, names });
    if (state === "ok") deps.onAsked();
    return state === "ok" || state === "unusable" || isLate ? APPLIED : null;
  };

  const start = async (add: QueueAddWanted): Promise<Outcome | null> => {
    const checked = await jobs.check_queue_add({ add, now: nowMs() });
    if (checked.state === "failed") return checked;
    await writeRecord({ add_id: add.add_id, at: nowMs() });
    if ("names" in checked) return await order(add, checked);
    if (!("path" in checked)) return checked;
    const asked = outcomeOf(await jobs.give_queue_add({ add, path: checked.path }));
    if (add.how.kind === "run_once") return asked;
    deps.onAsked();
    return asked?.state === "failed" ? asked : null;
  };

  const advance = async (add: QueueAddWanted, record: AddRecord | undefined): Promise<Outcome | null> => {
    if (!(await deps.isRunning(add.session_id))) return record === undefined ? failed("セッションのコンテナが動いていない") : null;
    if (record === undefined) return await start(add);
    const settled = await jobs.settle_queue_add({ add, asked_at: record.at, now: nowMs(), plan: deps.planOf(add.session_id) });
    if (settled.state === "wait") return null;
    return settled.state === "order" ? await order(add, settled) : settled;
  };

  return createSerialResults<QueueAddWanted, QueueAddResult>({
    idOf: ({ add_id }) => add_id,
    skip: ({ add_id }, pending) => pending.some((result) => result.add_id === add_id),
    run: async (add) => {
      const { session_id, add_id } = add;
      const record = (await readRecords()).find((one) => one.add_id === add_id);
      // サーバーが書けなかった結果は、打たずに送り直す
      const outcome = record?.outcome ?? (await advance(add, record));
      if (outcome === null) return null;
      if (record?.outcome === undefined) await writeRecord({ add_id, at: record?.at ?? nowMs(), outcome });
      return { session_id, add_id, ...outcome };
    },
    signal,
    onDone: deps.onDone,
  });
}
