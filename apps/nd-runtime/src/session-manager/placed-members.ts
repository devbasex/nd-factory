import type { SessionMembersOf } from "@nd-factory/contracts/machine-endpoint";
import type { SessionManager } from "../session-containers.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";

// セッションのコンテナに置く、チームのメンバーの GitHub の利用者 ID の一覧（docs/nd-factory/detail/session-claude.md の「チームのメンバーの一覧」）

const MINUTE_MS = 60_000;
/** 確かめてからこの長さがたったら、一覧が同じでも読み直しを求める。答えを 1 回受けられなくても、確かめた時刻が 1 時間に 1 回は新しくなるよう、1 時間より短くする */
const CONFIRM_MS = 55 * MINUTE_MS;
/** 確かめ直しに答えが無かったときに、次に求めるまでの長さ。ハートビートごとに求めると、そのたびに API が全部を読む */
const CONFIRM_RETRY_MS = 5 * MINUTE_MS;

/** API から受けた一覧。`text` はコンテナに置く中身で、渡せる一覧が無ければ空の文字列（消す） */
type Received = { readonly version: number; readonly confirmedAt: number; readonly text: string };

/** 置くファイルの中身。使う側（NDF）と決めた形で、決めた項目のほかは写さない */
function membersText(members: SessionMembersOf["members"], confirmedAt: number): string {
  if (members === null) return "";
  const { github_user_ids, unlinked } = members;
  return JSON.stringify({ version: 1, confirmed_at: new Date(confirmedAt).toISOString().replace(/\.\d+Z$/, "Z"), github_user_ids, unlinked });
}

export function createPlacedMembers({ now }: ManagerDeps, { patrolFailed }: SessionHost, { placeFile }: ContainerFiles) {
  const received = new Map<string, Received>();
  /** コンテナに置いた中身。消したら空の文字列 */
  const placed = new Map<string, string>();
  /** 置いている途中のセッション。古い一覧が後から上書きしないよう、重ねて置かず、次のハートビートで比べ直す */
  const placing = new Set<string>();
  let isConfirming = false;
  let confirmAskedAt: number | null = null;

  /** `at` から `ms` がたったか。時計が戻されて `at` が先の時刻になったときも、たったとみなす */
  const hasPassed = (at: number, ms: number): boolean => now() < at || now() - at >= ms;

  const membersAsk: SessionManager["membersAsk"] = () => {
    const lists = [...received];
    isConfirming = lists.some(([, { confirmedAt }]) => hasPassed(confirmedAt, CONFIRM_MS)) && (confirmAskedAt === null || hasPassed(confirmAskedAt, CONFIRM_RETRY_MS));
    return { held: lists.map(([session_id, { version }]) => ({ session_id: session_id as SessionMembersOf["session_id"], version })), ...(isConfirming ? { confirm: true } : {}) };
  };

  const place = async (sessionId: string, text: string): Promise<void> => {
    placing.add(sessionId);
    placed.set(sessionId, text);
    const done = await placeFile(sessionId, "members", text);
    if (done?.code !== 0) {
      placed.delete(sessionId);
      // チームを外れた人の残る一覧を使わせない
      if (text !== "") await placeFile(sessionId, "members", "");
      await patrolFailed(sessionId, "session_members_not_placed", done);
    }
    placing.delete(sessionId);
  };

  const placeSessionMembers: SessionManager["placeSessionMembers"] = (lists, sessions) => {
    if (isConfirming) confirmAskedAt = now();
    // コンテナの様子を読めなかった回にも空で呼ばれるので、覚えた一覧を捨てない
    if (sessions.length === 0) return;
    const states = new Map<string, (typeof sessions)[number]["state"]>(sessions.map(({ session_id, state }) => [session_id, state]));
    const isAlive = (sessionId: string): boolean => states.has(sessionId) && states.get(sessionId) !== "stopped";
    for (const sessionId of [...received.keys()].filter((id) => !isAlive(id))) {
      received.delete(sessionId);
      placed.delete(sessionId);
    }
    const confirmedAt = now();
    for (const { session_id, version, members } of lists) if (isAlive(session_id)) received.set(session_id, { version, confirmedAt, text: membersText(members, confirmedAt) });
    for (const [sessionId, { text }] of received) {
      if (states.get(sessionId) === "running" && !placing.has(sessionId) && placed.get(sessionId) !== text) void place(sessionId, text);
    }
  };

  /** 置いたことを忘れ、次のハートビートで置き直す */
  const forget = (sessionId: string): void => void placed.delete(sessionId);

  return { membersAsk, placeSessionMembers, forget };
}
