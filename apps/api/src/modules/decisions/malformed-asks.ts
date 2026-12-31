import type { HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { malformedAsksText } from "@nd-factory/contracts/triage";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { askConversationWrites, conversationOf } from "../local/queue-asks.ts";
import { readSessions } from "../local/rows.ts";
import { containerOf, type TriageAsk } from "./triage.ts";

// 形に合わず、依頼にできない質問と検証依頼（docs/nd-factory/detail/decisions.md の「形に合わない質問の知らせ」、#3490）。
// 一覧をマシンの行に置いてフロントに出し、オーガナイザーの会話へ 1 回だけ、直して出し直すよう頼む

type Kept = NonNullable<MachineRow["malformed_asks"]>[number];
const isSame = (a: Omit<Kept, "told">, b: Omit<Kept, "told">): boolean =>
  a.container_id === b.container_id && a.question_id === b.question_id && a.kind === b.kind && a.fields.join() === b.fields.join();

/**
 * 今の一覧。質問を読めたセッションの分は届いた一覧に置き換え、直ったものと無くなったものを消す。
 * 読めなかったセッションの分は前のまま残し、コンテナが無くなったと分かった分だけを消す。
 * 出力が壊れていて形に合わない質問が 1 つも届かなければ、直ったのか読めなかったのかが分からないので、読めなかったとする（消すと、読めたときにもう一度知らせる）。
 * 読めなかったリポジトリの名前が届いたセッションは、壊れていたのがほかのクローンの `ndf run --status` だけで、コンテナに 1 か所の質問は全部読めている（#3893）
 */
function mergedAsks(before: readonly Kept[], { approvals_waiting: waiting = [], malformed_asks: found = [], approvals_unread_repositories: named = [], containers }: HeartbeatRequest): Kept[] {
  const isUnsure = ({ container_id, unread = [] }: (typeof waiting)[number]): boolean =>
    unread.some(({ reason }) => reason === "output_broken") && ![...found, ...named].some((one) => one.container_id === container_id);
  const read = new Set(waiting.filter((place) => !isUnsure(place)).map(({ container_id }) => container_id));
  const kept = before.filter(({ container_id }) => !read.has(container_id) && containers?.sessions?.some(({ session_id }) => session_id === container_id) !== false);
  return [...kept, ...found.filter(({ container_id }) => read.has(container_id)).map((ask) => ({ ...ask, told: before.some((b) => b.told && isSame(b, ask)) }))];
}

/**
 * マシンの行に重ねる一覧と、オーガナイザーの会話への知らせの書き込み。呼び手が 1 つのトランザクションで書く。
 * まだ知らせていないものを、セッションごとに 1 つの文にまとめる。会話が無いセッションと、文に収まらない分は、次のハートビートで知らせる
 */
export async function malformedAsksHeartbeat(db: Db, machine: MachineRow, request: HeartbeatRequest, { clock, audit }: TriageAsk): Promise<{ readonly set: Pick<MachineRow, "malformed_asks">; readonly writes: readonly TransactItem[] }> {
  const before = machine.malformed_asks ?? [];
  if (request.approvals_waiting === undefined || (before.length === 0 && request.malformed_asks === undefined)) return { set: {}, writes: [] };
  const asks = mergedAsks(before, request);
  const untold = asks.filter(({ told }) => !told);
  if (untold.length === 0) return { set: { malformed_asks: asks }, writes: [] };
  const machineId = machine.machine_id as Id<"mch">;
  const sessions = await readSessions(db, machineId);
  const told = new Set<Kept>();
  const writes: TransactItem[] = [];
  for (const containerId of new Set(untold.map(({ container_id }) => container_id))) {
    const container = await containerOf(db, machineId, containerId);
    const conversation = container === null ? null : conversationOf(container, sessions, clock.epochMs());
    if (conversation === null) continue;
    const here = untold.filter(({ container_id }) => container_id === containerId);
    const { text, told: count } = malformedAsksText(here);
    for (const ask of here.slice(0, count)) told.add(ask);
    writes.push(...askConversationWrites({ machineId, conversation, text, clock, audit }));
  }
  return { set: { malformed_asks: asks.map((ask) => (told.has(ask) ? { ...ask, told: true } : ask)) }, writes };
}
