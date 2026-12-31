import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RequirementsMeta } from "@nd-factory/contracts/onboarding";
import { SESSION_NAME_MAX } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { DevelopmentError } from "./development-github.ts";

// 最初の Issue を渡して、プロジェクトの開発のセッションを 1 つだけ始める（docs/nd-factory/onboarding.md の「作り始める」）。
// ミッションの証明で API を直に呼ぶ。サーバーは同じ冪等キーに前の結果を返し、断った結果も返し続けるので、
// 応答が無ければ同じキーで、断られたら新しいキーで頼み直す。どちらにするかを AI の判断に任せない

const TIMEOUT_MS = 30_000;
/** 要求を実行せずに返す理由。前の要求が残っているので、キーを替えずに待つ */
const UNSETTLED: ReadonlySet<string> = new Set(["in_progress", "idempotency_key_reused"]);

type Session = NonNullable<RequirementsMeta["session"]>;
type Target = Pick<Session, "project_id" | "machine_id">;

/** セッションの今の状態。none はまだ始めていない、not_started は断られた。problem は、始める途中で失敗した理由 */
type SessionState =
  | { readonly state: "none" }
  | { readonly state: "not_started"; readonly reason: string }
  | { readonly state: string; readonly session_id: string; readonly machine_id: string; readonly problem?: { readonly code: string; readonly text: string } };

/** ミッションの証明で API を呼ぶ口。操作の表は大きいので、このコマンドを使うときだけ読む */
async function apiOf(secrets: string, doFetch: typeof fetch) {
  const read = async (name: string): Promise<string> => {
    try {
      return (await readFile(join(secrets, "mission", name), "utf8")).trim();
    } catch (error) {
      throw new DevelopmentError("nd-factory の API を呼ぶ証明がまだ無い。少し待ってから、同じコマンドをもう一度実行する", { cause: error });
    }
  };
  const [baseUrl, header] = [await read("api"), await read("header")];
  const { createOperationClient, httpTransport } = await import("@nd-factory/contracts/client");
  const timed: typeof fetch = async (input, init) => await doFetch(input, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  return createOperationClient(httpTransport({ baseUrl, fetch: timed, token: () => Promise.resolve(header.replace(/^Authorization: Bearer /i, "")) }));
}
type Api = Awaited<ReturnType<typeof apiOf>>;

/** 要求が届いたか分からないか、サーバーが要求全体を断った。何も決まっていないので、残したキーのまま頼み直せる */
const unknown = (what: string, cause: unknown): DevelopmentError =>
  new DevelopmentError(`${what}（${cause instanceof Error ? cause.message : String(cause)}）。同じコマンドをもう一度実行する（二重には始まらない）`, { cause });

async function callOne<T>(what: string, call: () => Promise<{ ok: true; results: T[] } | { ok: false; reason: string }>): Promise<T> {
  let reply: Awaited<ReturnType<typeof call>>;
  try {
    reply = await call();
  } catch (error) {
    throw unknown(what, error);
  }
  const [result] = reply.ok ? reply.results : [];
  if (result === undefined) throw unknown(what, reply.ok ? "結果が無い" : reply.reason);
  return result;
}

async function find(api: Api, session: Session): Promise<SessionState | null> {
  const what = "セッションの状態を確かめられない";
  const listed = await callOne(what, async () => await api.call("session_containers.list", [{ machine_id: session.machine_id }]));
  if (!listed.ok) throw unknown(what, listed.reason);
  const row = listed.items.find(({ session_id }) => session_id === session.session_id);
  if (row === undefined) return null;
  return { state: row.state, session_id: row.session_id, machine_id: row.machine_id, ...(row.problem === null ? {} : { problem: row.problem }) };
}

/** 開発のセッションへ最初に送る文。作ったばかりのリポジトリには .ndf/ が無い */
const firstMessageOf = (url: string): string =>
  `.ndf/ がまだ無ければ、先に NDF のセットアップをしてください。その後、Issue #${url.split("/").at(-1)}（${url}）を小さな Issue に分け、計画に入れて始めてください。`;

type Request = { readonly repository: string; readonly issueUrl: string; readonly target: Target | null };
type Deps = { readonly secrets: string; readonly doFetch: typeof fetch; readonly clock: Clock; readonly save: (session: Session | undefined) => Promise<void> };

/** 前に始めたセッションの答え。失敗して止まったものは、同じ PC なら同じセッションを始め直す。新しく始めるものなら null */
async function continued(api: Api, current: Session, found: SessionState, target: Target): Promise<SessionState | null> {
  if (!("session_id" in found)) return null;
  if (found.state !== "failed") return found;
  if (current.machine_id !== target.machine_id) return null;
  const { machine_id, session_id } = found;
  const resumed = await callOne("セッションを始め直せたか分からない", async () => await api.call("session_containers.resume", [{ machine_id, session_id }]));
  return resumed.ok ? { state: resumed.item.state, session_id, machine_id } : { state: "not_started", reason: resumed.reason };
}

/** 始まったか分からないまま残っている頼み。無ければ null。違う相手には、確かめるまで頼めない */
function waitingFor(current: Session | undefined, target: Target): Session | null {
  if (current === undefined || current.session_id !== undefined) return null;
  if (current.machine_id === target.machine_id && current.project_id === target.project_id) return current;
  throw new DevelopmentError(`前に頼んだセッションが始まったか分からない。先に onboarding session <ファイル> ${current.project_id} ${current.machine_id} で確かめる`);
}

/** セッションを作る。頼む前にキーを残し、結果が決まったら書き換える */
async function createOne(api: Api, asked: Session, { repository, issueUrl }: Request, save: Deps["save"]): Promise<SessionState> {
  await save(asked);
  const { project_id, machine_id, key } = asked;
  const name = (repository.split("/")[1] ?? repository).slice(0, SESSION_NAME_MAX);
  const made = await callOne("セッションが始まったか分からない", async () =>
    await api.call("session_containers.create", [{ project_id, machine_id, repository, name, first_message: firstMessageOf(issueUrl), idempotency_key: key }]));
  if (made.ok) {
    await save({ ...asked, session_id: made.item.session_id });
    return { state: made.item.state, session_id: made.item.session_id, machine_id };
  }
  if (UNSETTLED.has(made.reason)) throw unknown("前に頼んだ作成がまだ終わっていない", made.reason);
  await save(undefined);
  return { state: "not_started", reason: made.reason };
}

/** target が無ければ今の状態を読むだけ。あれば始める。もうあれば始めず、失敗して止まったものは、同じ PC なら同じセッションを始め直す */
export async function startSession(current: Session | undefined, request: Request, { secrets, doFetch, clock, save }: Deps): Promise<SessionState> {
  const { target } = request;
  if (current === undefined && target === null) return { state: "none" };
  const api = await apiOf(secrets, doFetch);
  const found = current?.session_id === undefined ? null : await find(api, current);
  if (target === null) return found ?? { state: "none" };
  const kept = current === undefined || found === null ? null : await continued(api, current, found, target);
  if (kept !== null) return kept;
  const { project_id, machine_id } = target;
  return await createOne(api, waitingFor(current, target) ?? { project_id, machine_id, key: newIdempotencyKey(clock) }, request, save);
}
