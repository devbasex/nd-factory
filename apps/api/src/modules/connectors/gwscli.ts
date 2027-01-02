import type { OauthConnector } from "@nd-factory/contracts/connectors";
import type { ConnectorConnectionRow } from "@nd-factory/contracts/rows/connectors";
import { errorNameOf } from "@nd-factory/core/log";
import type { Admission, ConnectorCallRecord, ConnectorGrant, ConnectorRelayDeps } from "./ports.ts";
import { NO_TEAM_TEXT } from "./relay-offers.ts";
import { createTokenSource, dataScopesOf, ReauthRequiredError, ScopeRefusedError, scopesOf, type WantedScopes } from "./tokens.ts";

// セッションの gwscli に、Google の access token だけを渡す（docs/nd-factory/google-connection.md の「gwscli のコマンド」「渡す権限を分ける」）。
// 更新用の token は応答に載せない。理由の文は、読むのが言語モデルなので英語だけで書く

/** gwscli に token を渡すコネクタの種類 */
export const GOOGLE_ID = "google_workspace";
// 作るか開いたファイルに書ける権限。「読むだけ」の間は渡さない
const WRITE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const wantedOf = ({ scopes }: OauthConnector, access: ConnectorConnectionRow["access"]): WantedScopes => (access === "write" ? { scopes: dataScopesOf(scopes.write), narrow: false } : { scopes: dataScopesOf(scopes.read).filter((scope) => scope !== WRITE_SCOPE), narrow: true });

type GoogleGrant = ConnectorGrant & { readonly connector: OauthConnector };
/** 通した要求。grant が null なら、コネクタか種類のトグルが Off。isOpen は、プロジェクトが公開のリポジトリを含むか、非公開と確かめられないか */
export type GwscliAdmission = Omit<Admission, "grants"> & { readonly teamId: string | null; readonly grant: GoogleGrant | null; readonly isOpen: () => Promise<boolean> };
type GwscliDeps = Pick<ConnectorRelayDeps, "store" | "cipher" | "record" | "clock" | "log" | "fetch" | "wait"> & {
  readonly admit: (proof: string) => Promise<GwscliAdmission | null>;
  readonly webOrigin: string;
};
type Given = { readonly outcome: "done"; readonly token: string } | { readonly outcome: Exclude<ConnectorCallRecord["outcome"], "done">; readonly message: string };

const refused = (message: string): Given => ({ outcome: "refused", message });
const OPEN_PROJECT = "This project contains a public repository, or one that could not be confirmed private, so Google Workspace is not used here until the user chooses this project in the plugins page of their nd-factory account.";

export function createGwscliTokens(deps: GwscliDeps): (request: Request) => Promise<Response> {
  const { clock, log, webOrigin } = deps;

  async function tokenFor(connector: OauthConnector, connection: ConnectorConnectionRow, access: ConnectorConnectionRow["access"], connectText: string): Promise<Given> {
    const wanted = wantedOf(connector, access);
    try {
      const tokens = await createTokenSource(deps, wanted).current(connector, connection, []);
      const scopes = scopesOf(tokens);
      // 範囲が分からない token も渡さない
      if (scopes.length > 0 && scopes.every((scope) => wanted.scopes.includes(scope))) return { outcome: "done", token: tokens.access_token };
    } catch (error) {
      if (error instanceof ReauthRequiredError) return { outcome: "reauth_required", message: `Google Workspace must be connected again. ${connectText}` };
      if (!(error instanceof ScopeRefusedError)) {
        log.error("gwscli に渡す token を用意できない", { error: errorNameOf(error) });
        return { outcome: "failed", message: "Google could not be reached or did not renew the access. Try again later." };
      }
    }
    return refused(
      access === "read"
        ? "The user or the team allows Google Workspace to read only, and Google did not issue an access token confirmed to be read-only, so gwscli cannot be used. Read the files with the google_workspace connector tools instead."
        : "Google did not issue an access token confirmed to cover only Drive and document files, so gwscli cannot be used. Read the files with the google_workspace connector tools instead.",
    );
  }

  async function give({ grant, teamId, isOpen }: GwscliAdmission & { readonly grant: GoogleGrant }): Promise<Given> {
    if (grant.noTeam !== undefined) return refused(NO_TEAM_TEXT[grant.noTeam]);
    const connectText = `Ask the user to open this URL and allow access: ${webOrigin}/connect/google-workspace?team=${teamId}`;
    if (grant.stopped) return refused("Google Workspace is stopped by the team. The team owner can allow it again.");
    if (grant.turnedOff === true) return refused(`The user has not turned on Google Workspace for this project. ${(await isOpen()) ? OPEN_PROJECT : "The user can turn it on in the plugins page of their nd-factory account."}`);
    // つないでも使えないプロジェクトでは、つなぐ URL を出さない
    if (grant.connection === null) return refused((await isOpen()) ? OPEN_PROJECT : `Google Workspace is not connected. ${connectText}`);
    if (grant.connection.state === "reauth_required") return { outcome: "reauth_required", message: `Google Workspace must be connected again. ${connectText}` };
    return tokenFor(grant.connector, grant.connection, grant.access, connectText);
  }

  async function answer(request: Request): Promise<Response> {
    const proof = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    const admission = proof === undefined ? null : await deps.admit(proof);
    if (admission === null) return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
    const { grant, userId, sessionId, projectId } = admission;
    if (grant === null) return new Response(null, { status: 404 });
    const given = await give({ ...admission, grant });
    // 記録を書けなければ投げ、token を渡さない
    await deps.record({ at: clock.iso(), userId, sessionId, projectId, connector: GOOGLE_ID, tool: "gwscli", outcome: given.outcome, feature: given.outcome === "done" ? grant.connector.flag : null });
    return given.outcome === "done" ? Response.json({ access_token: given.token }, { headers: { "cache-control": "no-store" } }) : Response.json({ message: given.message }, { status: given.outcome === "failed" ? 503 : 403 });
  }

  return async (request) => {
    try {
      return await answer(request);
    } catch (error) {
      log.error("gwscli の要求を扱えない", { error: errorNameOf(error) });
      return new Response(null, { status: 503 });
    }
  };
}
