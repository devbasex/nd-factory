import { join } from "node:path";
import type { QueueAddResult, QueueAddWanted } from "@nd-factory/contracts/machine-endpoint";
import { sameOrder } from "@nd-factory/contracts/queue-order";
import { QUEUE_REASON_MAX } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { cut } from "./approvals.ts";
import { askSupervisor, type NdfCommandResult, orderSupervisor, readPlanFacts, runOnce } from "./ndf-runs.ts";
import { type Clone, hasLeft, type OwnIssuesDeps, readAccount, readClones } from "./own-issues.ts";
import type { PlanFacts } from "./plan-facts.ts";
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
const recordsFile = z.object({ records: z.array(recordSchema) });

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

const outcomeOf = ({ state, text }: NdfCommandResult): Outcome | null => (state === "ok" ? APPLIED : state === "unknown" ? null : failed(text ?? "ndf が受けなかった"));

export function createQueueAdder(deps: QueueAddsDeps): SerialResults<QueueAddWanted, QueueAddResult> {
  const { signal, nowMs } = deps;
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

  /** 計画に現れた項目を、落とした位置へ動かす。NDF が受けなければ、次に届いたときに試し直す */
  const order = async (place: SessionPlace, path: string, queued: readonly string[], { number, how }: QueueAddWanted): Promise<boolean> => {
    const name = `#${number}`;
    if (how.kind !== "plan" || !queued.includes(name)) return true;
    const names = placed(queued, name, how.before);
    if (sameOrder(names, queued)) return true;
    const { state } = await orderSupervisor(place.run("ndf"), path, names, signal);
    if (state === "ok") deps.onAsked();
    return state === "ok" || state === "unusable";
  };

  /** 打った後の見直し。まだ決まらなければ null */
  const settle = async (add: QueueAddWanted, place: SessionPlace, { path }: Clone, plan: PlanFacts | null, askedAt: number): Promise<Outcome | null> => {
    const isLate = nowMs() - askedAt >= APPEAR_WAIT_MS;
    if (plan !== null && plan.at > askedAt) {
      const planned = plan.repos.get(path);
      if (planned?.numbers.has(add.number) === true) return (await order(place, path, planned.queued, add)) || isLate ? APPLIED : null;
      const wish = plan.wishes.findLast(({ repo, text, at }) => repo === path && text === askText(add.number) && Date.parse(at) >= askedAt - SECOND_MS);
      if (wish !== undefined) return wish.refused ? failed(wish.reasons.join("。") || "NDF が断った") : APPLIED;
    }
    return isLate ? failed("NDF へ送ったが、1 時間たっても計画に現れない。計画が止まっていないかを確かめる") : null;
  };

  /** 流し始める途中で nd ランタイムが止まった。もう一度打たずに、流れているかだけを見る */
  const settleRun = async ({ number }: QueueAddWanted, place: SessionPlace, { path }: Clone): Promise<Outcome | null> => {
    const flowing = await readFlowingIssues(place.run("sh"), path);
    if (flowing === null) return null;
    return flowing.has(number) ? APPLIED : failed("流し始めたかを確かめられない。進捗に無ければ、もう一度実行する");
  };

  const start = async (add: QueueAddWanted, place: SessionPlace, clone: Clone): Promise<Outcome | null> => {
    const account = await readAccount(place, add.github_user_ids, signal);
    if (typeof account === "string") return failed(account in ACCOUNT_PROBLEMS ? ACCOUNT_PROBLEMS[account as keyof typeof ACCOUNT_PROBLEMS] : "GitHub のアカウントを確かめられない");
    const ndf = place.run("ndf");
    const plan = await readPlanFacts(ndf, clone.path, nowMs(), signal);
    if (plan === null) return failed("NDF の計画を読めない");
    const refusal = refusalOf(add, clone, plan);
    if (refusal !== null) return failed(refusal);
    const askedAt = nowMs();
    await writeRecord({ add_id: add.add_id, at: askedAt });
    if (add.how.kind === "run_once") return outcomeOf(await runOnce(ndf, clone.path, add.number, signal));
    // もう計画にあれば打たず、位置だけを決める
    if (plan.repos.get(clone.path)?.numbers.has(add.number) === true) return await settle(add, place, clone, { ...plan, at: askedAt + 1 }, askedAt);
    const asked = outcomeOf(await askSupervisor(ndf, clone.path, askText(add.number), signal));
    deps.onAsked();
    return asked?.state === "failed" ? asked : null;
  };

  const advance = async (add: QueueAddWanted, record: AddRecord | undefined): Promise<Outcome | null> => {
    const place = await deps.sessionPlace(add.session_id);
    if (place === null) return record === undefined ? failed("セッションのコンテナが動いていない") : null;
    const clones = await readClones(place, [add.github], signal);
    const clone = clones?.get(add.github.toLowerCase());
    if (clone === undefined) return record === undefined ? failed(`コンテナに origin が ${add.github} のクローンが無い`) : null;
    if (record === undefined) return await start(add, place, clone);
    return add.how.kind === "run_once" ? await settleRun(add, place, clone) : await settle(add, place, clone, deps.planOf(add.session_id), record.at);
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
