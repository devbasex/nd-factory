import type { RequirementsMeta } from "@nd-factory/contracts/onboarding";
import { SESSION_NAME_MAX } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { type Api, apiOf, callOne, unknown } from "./development-api.ts";
import { DevelopmentError } from "./development-github.ts";

// 最初の Issue を渡して、プロジェクトの開発のセッションを 1 つだけ始める（docs/nd-factory/onboarding.md の「作り始める」と docs/nd-factory/detail/development-start.md）。
// ミッションの証明で API を直に呼ぶ。サーバーは同じ冪等キーに前の結果を返し、断った結果も返し続けるので、
// 応答が無ければ同じキーで、断られたら新しいキーで頼み直す。どちらにするかを AI の判断に任せない

/** 要求を実行せずに返す理由。前の要求が残っているので、キーを替えずに待つ */
const UNSETTLED: ReadonlySet<string> = new Set(["in_progress", "idempotency_key_reused"]);

type Session = NonNullable<RequirementsMeta["session"]>;
type Target = Pick<Session, "project_id" | "machine_id">;

/** セッションの今の状態。none はまだ始めていない、not_started は断られた。problem は、始める途中で失敗した理由 */
type SessionState =
  | { readonly state: "none" }
  | { readonly state: "not_started"; readonly reason: string }
  | { readonly state: string; readonly session_id: string; readonly machine_id: string; readonly problem?: { readonly code: string; readonly text: string } };

async function find(api: Api, session: Session): Promise<SessionState | null> {
  const what = "セッションの状態を確かめられない";
  const listed = await callOne(what, async () => await api.call("session_containers.list", [{ machine_id: session.machine_id }]));
  if (!listed.ok) throw unknown(what, listed.reason);
  const row = listed.items.find(({ session_id }) => session_id === session.session_id);
  if (row === undefined) return null;
  return { state: row.state, session_id: row.session_id, machine_id: row.machine_id, ...(row.problem === null ? {} : { problem: row.problem }) };
}

type Request = {
  readonly repository: string;
  /** 開発のセッションへ最初に送る文 */
  readonly firstMessage: string;
  readonly target: Target | null;
  /** 前に頼んだセッションが始まったかを確かめるコマンド。止まった理由に書く */
  readonly retryWith: (waiting: Target) => string;
};
type Deps = { readonly secrets: string; readonly doFetch: typeof fetch; readonly clock: Clock; readonly save: (session: Session | undefined) => Promise<void> };

/** target が無ければ今の状態を読むだけ。あれば始める。もうあれば始めず、失敗して止まったものは、同じ PC なら同じセッションを始め直す */
export async function startSession(current: Session | undefined, { repository, firstMessage, target, retryWith }: Request, { secrets, doFetch, clock, save }: Deps): Promise<SessionState> {
  if (current === undefined && target === null) return { state: "none" };
  const api = await apiOf(secrets, doFetch);
  const found = current?.session_id === undefined ? null : await find(api, current);
  if (target === null) return found ?? { state: "none" };
  if (current !== undefined && found !== null && "session_id" in found) {
    if (found.state !== "failed") return found;
    if (current.machine_id === target.machine_id) {
      const resumed = await callOne("セッションを始め直せたか分からない", async () => await api.call("session_containers.resume", [{ machine_id: found.machine_id, session_id: found.session_id }]));
      return resumed.ok ? { state: resumed.item.state, session_id: found.session_id, machine_id: found.machine_id } : { state: "not_started", reason: resumed.reason };
    }
  }
  const waiting = current !== undefined && current.session_id === undefined ? current : null;
  if (waiting !== null && (waiting.machine_id !== target.machine_id || waiting.project_id !== target.project_id)) {
    throw new DevelopmentError(`前に頼んだセッションが始まったか分からない。先に ${retryWith(waiting)} で確かめる`);
  }
  const { project_id, machine_id } = target;
  const asked: Session = waiting ?? { project_id, machine_id, key: newIdempotencyKey(clock) };
  await save(asked);
  const name = (repository.split("/")[1] ?? repository).slice(0, SESSION_NAME_MAX);
  const made = await callOne("セッションが始まったか分からない", async () =>
    await api.call("session_containers.create", [{ project_id, machine_id, repository, name, first_message: firstMessage, idempotency_key: asked.key }]));
  if (made.ok) {
    await save({ ...asked, session_id: made.item.session_id });
    return { state: made.item.state, session_id: made.item.session_id, machine_id };
  }
  if (UNSETTLED.has(made.reason)) throw unknown("前に頼んだ作成がまだ終わっていない", made.reason);
  await save(undefined);
  return { state: "not_started", reason: made.reason };
}
