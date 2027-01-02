import { connectorAuthRequestCodec, type ConnectorAuthRequestRow, connectorId } from "@nd-factory/contracts/rows/connectors";
import { AUTH_WAIT_PATH } from "@nd-factory/contracts/connectors";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { errorNameOf, type Logger } from "@nd-factory/core/log";
import type { ConnectorCaller, UsableConnector } from "../local/connector-proofs.ts";
import { loadAll } from "../projects/rows.ts";
import { authBlockOf } from "./auth-asks.ts";

// 待っているセッションの nd-connect --wait に、認証の依頼 1 件の今の状態を答える口（docs/nd-factory/connector-auth-requests.md の「ワーカーの待ち」）。
// 済んだ依頼は行ごと消えるので、待つ側が前の答えの種類を ?connector= で渡し、その種類の接続を今使えることで「済んだ」を確かめる。
// 証明を示したセッションが待っていない依頼は、無いものと同じに 404 で答える

type Waiter = Pick<ConnectorCaller, "userId" | "sessionId" | "team"> & { readonly usable: (connector: string) => Promise<UsableConnector> };
type AuthWaitDeps = {
  readonly db: Db;
  readonly log: Logger;
  readonly admit: (proof: string) => Promise<Waiter | null>;
  // 本人が認証するフロントの URL
  readonly settingsUrl: string;
};
type AuthWait = { readonly state: "waiting" | "declined" | "done"; readonly connector: string };

/** 本人が今認証すれば進むか。待つ間に、チームが止めたか本人が無効にしたものは、待っても進まない */
async function canProceed({ db, log }: AuthWaitDeps, { usable }: Waiter, { connector, team_id }: ConnectorAuthRequestRow): Promise<boolean> {
  const now = await usable(connector);
  return (now.ok || now.refusal === "not_connected" || now.refusal === "reauth_required") && (await authBlockOf({ db, log }, connector, team_id as Id<"team">)) === null;
}

async function waitOf(deps: AuthWaitDeps, waiter: Waiter, requestId: string, known: string | null): Promise<AuthWait | null> {
  const { userId, sessionId, team, usable } = waiter;
  if (team.kind !== "team") return null;
  const rows = (await loadAll(deps.db, connectorAuthRequestCodec, `HOLDER#${userId}`, "AUTH_REQUEST#", "connectors")).map(({ row }) => row).filter(({ team_id }) => team_id === team.teamId);
  const asked = rows.find(({ request_id }) => request_id === requestId);
  if (asked?.waiting.some(({ session_id }) => session_id === sessionId) === true) return (await canProceed(deps, waiter, asked)) ? { state: "waiting", connector: asked.connector } : null;
  // 「今回は認証しない」の後にほかのセッションが呼ぶと、行の ID が替わる
  const row = asked ?? rows.find(({ connector }) => connector === known);
  if (row?.declined_session_ids.includes(sessionId) === true) return { state: "declined", connector: row.connector };
  return known !== null && (await usable(known)).ok ? { state: "done", connector: known } : null;
}

export function createAuthWaits(deps: AuthWaitDeps): (request: Request) => Promise<Response> {
  async function answer(request: Request): Promise<Response> {
    const proof = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    const waiter = proof === undefined ? null : await deps.admit(proof);
    if (waiter === null) return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
    if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
    const { pathname, searchParams } = new URL(request.url);
    const wait = await waitOf(deps, waiter, pathname.slice(AUTH_WAIT_PATH.length), connectorId.safeParse(searchParams.get("connector")).data ?? null);
    return wait === null ? new Response(null, { status: 404 }) : Response.json({ ...wait, url: deps.settingsUrl }, { headers: { "cache-control": "no-store" } });
  }

  return async (request) => {
    try {
      return await answer(request);
    } catch (error) {
      deps.log.error("認証の依頼の状態を答えられない", { error: errorNameOf(error) });
      return new Response(null, { status: 503 });
    }
  };
}
