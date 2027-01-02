import { createHash } from "node:crypto";
import { type Connector, connectorsOn, customConnectorOf, customConnectorsOn } from "@nd-factory/contracts/connectors";
import type { ConnectorProof, connectorProofsRequest } from "@nd-factory/contracts/machine-endpoint";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { connectorAppCodec, connectorAppKey, connectorConnectionCodec, connectorConnectionKey, type ConnectorConnectionRow, connectorLimitCodec, connectorLimitKey, connectorProofCodec, connectorProofKey, customConnectorId, isChosenProject } from "@nd-factory/contracts/rows/connectors";
import { type MachineRow, type SealedSecrets, sessionContainerCodec, sessionContainerKey, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { CONNECTOR_PROOF_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { type Id, newTokenSecret } from "@nd-factory/core/ids";
import { sealCode } from "@nd-factory/core/sealed-code";
import type { Logger } from "@nd-factory/core/log";
import type { z } from "zod";
import { companyFit } from "../connectors/connection-teams.ts";
import { readMachine } from "../machines/rows.ts";
import { load, loadAll, loadProject } from "../projects/rows.ts";
import { isInScope } from "../plugins/scope.ts";
import type { FeatureFlags } from "../saas/flags.ts";
import { seatOf } from "../teams/seats-of.ts";
import { isMissionRow } from "./containers.ts";
import { isLive, isSameRun, sessionOfRequest, startedAt, stillSeated } from "./session-givable.ts";

// コネクタの証明の発行と、呼び出しごとの確かめ（docs/nd-factory/connectors.md の「コネクタの証明」）。
// 発行と確かめで同じ判定を使い、発行した後に止めたセッションと外れた席の証明を、次の 1 回から通さない

const TABLE = "connectors";
const sha256Of = (proof: string): string => createHash("sha256").update(proof, "utf8").digest("hex");

// refusal はログにだけ出す理由
export type IssuedConnectorProof = { readonly ok: true; readonly sealed: SealedSecrets; readonly writes: readonly TransactItem[] } | { readonly ok: false; readonly refusal: string };

/** このマシンで始める途中か動いているセッション 1 つの証明を作り、中継の宛先と一緒に要求の公開鍵で包む。書き込みは、要求の照合と 1 回のトランザクションで確定させる。トグルは呼ぶ側が先に見る */
export async function issueConnectorProof(db: Db, machine: MachineRow, request: z.infer<typeof connectorProofsRequest>, nowMs: number, relayUrl: string | null = null): Promise<IssuedConnectorProof> {
  if (relayUrl === null) return { ok: false, refusal: "relay_url_missing" };
  const session = await sessionOfRequest(db, machine, request);
  if (session === null || !isLive(session)) return { ok: false, refusal: "not_live" };
  const seated = await stillSeated(db, machine, session);
  if (!seated.ok) return seated;

  const expiresAtMs = nowMs + CONNECTOR_PROOF_LIFETIME_MS;
  const issued: ConnectorProof = { proof: newTokenSecret(), expires_at: new Date(expiresAtMs).toISOString(), relay_url: relayUrl };
  const item = rowToCreate(connectorProofCodec, {
    proof_sha256: sha256Of(issued.proof),
    user_id: machine.user_id,
    session_id: session.session_id,
    machine_id: session.machine_id,
    session_started_at: startedAt(session),
    expires_at: issued.expires_at,
    expire_at: expireAtSeconds(expiresAtMs),
  });
  return { ok: true, sealed: await sealCode(request.public_key, JSON.stringify(issued), "connector-proof"), writes: [putIfAbsent({ table: TABLE, item, onConflict: "fail" })] };
}

/**
 * セッションがコネクタに使うチーム。プロジェクトのセッションでは、始めたときから変わっていないプロジェクトのチーム、ミッションのセッションでは、始めるときに本人が選んだチーム。
 * none はミッションで選んでいない、changed は始めた後にプロジェクトのチームが変わったか、本人が選んだチームの席を外れた
 */
type ConnectorTeam = { readonly kind: "team"; readonly teamId: Id<"team"> } | { readonly kind: "none" | "changed" };
/** 証明を示した相手。isMission はミッションのセッションか */
export type ConnectorCaller = { readonly userId: Id<"usr">; readonly sessionId: string; readonly projectId: string; readonly team: ConnectorTeam; readonly isMission: boolean };

/** 照合に使うチームを、呼び出しのたびに今の行から決める。通せなければ null */
async function teamOfSession(db: Db, machine: MachineRow, session: SessionContainerRow): Promise<ConnectorTeam | null> {
  const seated = await stillSeated(db, machine, session);
  // 消えたプロジェクトは、変わったとは答えない
  if (!seated.ok) return seated.refusal === "assignment_changed" && (await loadProject(db, session.project_id)) !== null ? { kind: "changed" } : null;
  if (!isMissionRow(session)) return { kind: "team", teamId: seated.teamId as Id<"team"> };
  const chosen = session.connector_team_id as Id<"team"> | undefined;
  if (chosen === undefined) return { kind: "none" };
  return (await seatOf(db, chosen, machine.user_id as Id<"usr">)) === null ? { kind: "changed" } : { kind: "team", teamId: chosen };
}

/** 証明を示した相手を、今の状態で確かめる。通せなければ null で、理由は分けない（示した相手に、証明やセッションの有無を教えない） */
export async function readConnectorCaller(db: Db, flags: Pick<FeatureFlags, "isOn">, proof: string, nowMs: number): Promise<ConnectorCaller | null> {
  const row = (await load(db, connectorProofCodec, connectorProofKey({ proof_sha256: sha256Of(proof) }), TABLE))?.row;
  // TTL の削除は遅れるので、期限はこの列で照らす
  if (row === undefined || Date.parse(row.expires_at) <= nowMs) return null;
  const userId = row.user_id as Id<"usr">;
  // トグルは人ごとに決まる。証明の行だけは、その人を知るために先に読む
  if (!(await flags.isOn("connectors", userId))) return null;
  const [machine, session] = await Promise.all([readMachine(db, userId, row.machine_id as Id<"mch">), load(db, sessionContainerCodec, sessionContainerKey(row), "local")]);
  if (machine?.state !== "online" || session === null || !isLive(session.row) || !isSameRun(row, session.row)) return null;
  const team = await teamOfSession(db, machine, session.row);
  return team === null ? null : { userId, sessionId: row.session_id, projectId: session.row.project_id, team, isMission: isMissionRow(session.row) };
}

// 使えない理由。中継が、何をどこで直すかの文にして AI へ返す
type ConnectorRefusal = "disabled" | "stopped_by_team" | "turned_off" | "not_connected" | "team_changed" | "no_team";
// access は、本人が選んだ範囲とチームの上限の狭い方。チームが会社のドメインをまだ決めていなければ、会社を見分ける種類は read にする。write は読むことも含む
export type UsableConnector =
  | { readonly ok: true; readonly connection: ConnectorConnectionRow; readonly access: ConnectorConnectionRow["access"] } | { readonly ok: false; readonly refusal: ConnectorRefusal }
  // 再認証を待つ接続も、道具の一覧には残す
  | { readonly ok: false; readonly refusal: "reauth_required"; readonly connection: ConnectorConnectionRow };

// 接続が結んだアプリの登録が今もあるか。チームのアプリで結んでいない接続は、登録に頼らない。登録を消すか替えたら、前の登録で結んだ接続は使えない
async function hasApp(db: Db, { app, connector }: ConnectorConnectionRow): Promise<boolean> {
  if (app.kind !== "team") return true;
  return (await load(db, connectorAppCodec, connectorAppKey({ holder_id: app.team_id, connector }), TABLE))?.row.app_id === app.app_id;
}

const flagsOf = async (flags: Pick<FeatureFlags, "valuesFor">, { userId }: ConnectorCaller): Promise<ReadonlyMap<string, boolean>> => new Map((await flags.valuesFor(userId)).map(({ name, on }) => [name, on]));
const readConnections = async (db: Db, { userId }: ConnectorCaller): Promise<ConnectorConnectionRow[]> =>
  (await loadAll(db, connectorConnectionCodec, connectorConnectionKey({ holder_id: userId, connection_id: "" }).pk, "CONNECTION#", TABLE)).map(({ row }) => row);

/** 本人が自分で足したコネクタ。今のセッションで使えるかは、用意した種類と同じく readUsableConnector が決める */
export async function readCustomConnectors(db: Db, flags: Pick<FeatureFlags, "valuesFor">, caller: ConnectorCaller): Promise<readonly Connector[]> {
  if (!customConnectorsOn(await flagsOf(flags, caller))) return [];
  const added = (await readConnections(db, caller)).map(customConnectorOf).filter((connector) => connector !== null);
  return [...new Map(added.map((connector) => [connector.id, connector])).values()];
}

/** 確かめ終えた相手が、この種類のコネクタを今使えるか。呼び出しのたびに読み、接続のチームと会社を照らす。isOpen は、相手のプロジェクトが公開のリポジトリを含むか（GitHub に問い合わせるので、答えで変わるときだけ呼ぶ） */
export async function readUsableConnector(db: Db, log: Pick<Logger, "warn">, flags: Pick<FeatureFlags, "valuesFor">, caller: ConnectorCaller, connector: string, isOpen: () => Promise<boolean>): Promise<UsableConnector> {
  const on = await flagsOf(flags, caller);
  const isCustom = customConnectorId.safeParse(connector).success;
  if (!(isCustom ? customConnectorsOn(on) : connectorsOn(on).some(({ id }) => id === connector))) return { ok: false, refusal: "disabled" };
  if (caller.team.kind !== "team") return { ok: false, refusal: caller.team.kind === "none" ? "no_team" : "team_changed" };
  const { teamId } = caller.team;
  const [limit, connections] = await Promise.all([
    load(db, connectorLimitCodec, connectorLimitKey({ holder_id: teamId, connector }), TABLE),
    readConnections(db, caller),
  ]);
  if (limit?.row.limit === "stopped") return { ok: false, refusal: "stopped_by_team" };
  // チームの決まっていない接続と別のチームの接続は、つないでいないのと同じに断る。別のアカウントで黙って続けると、取り違えになる
  const chosen = connections.filter((row) => row.connector === connector && row.team_id === teamId);
  // 使う範囲から外したプロジェクトも、無効と同じに断る
  const inScope = chosen.filter((row) => row.enabled !== false && (row.scope === undefined || isInScope(row.scope, caller.projectId)));
  // 公開のリポジトリを含むプロジェクトは、つないだ後に見えたか公開に変わったものも、本人が選ぶまで使わせない
  const isPicked = (row: ConnectorConnectionRow) => isChosenProject(row, caller.projectId);
  // 自分で足したコネクタは審査していないので、ミッションのセッションでも、本人が選ぶまで使わせない
  const enabled = inScope.every(isPicked) || !((isCustom && caller.isMission) || (await isOpen())) ? inScope : inScope.filter(isPicked);
  if (chosen.length > 0 && enabled.length === 0) return { ok: false, refusal: "turned_off" };
  // 1 つに決まらなければ、どのアカウントで送るかを選ばない
  const [connection] = chosen.length > 1 ? [] : enabled;
  if (connection === undefined || !(await hasApp(db, connection))) return { ok: false, refusal: "not_connected" };
  const { kind: fit } = await companyFit(db, log, connection, teamId);
  if (fit === "mismatch" || fit === "unreadable") return { ok: false, refusal: "not_connected" };
  if (connection.state === "reauth_required") return { ok: false, refusal: "reauth_required", connection };
  return { ok: true, connection, access: limit?.row.limit === "read_only" || fit === "undecided" ? "read" : connection.access };
}
