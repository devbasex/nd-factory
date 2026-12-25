import { createHash } from "node:crypto";
import type { MissionToken, missionTokensRequest } from "@nd-factory/contracts/machine-endpoint";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { type MachineRow, type SealedSecrets, sessionContainerCodec, sessionContainerKey, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { MISSION_TOKENS_KEPT, missionTokenCodec, missionTokenKey, type MissionTokenRow } from "@nd-factory/contracts/rows/local/mission-tokens";
import { MISSION_TOKEN_LIFETIME_MS, MISSION_TOKEN_PREFIX } from "@nd-factory/contracts/tokens";
import type { AuthReaders } from "@nd-factory/core/auth";
import { putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { type Id, newTokenSecret } from "@nd-factory/core/ids";
import { sealCode } from "@nd-factory/core/sealed-code";
import type { z } from "zod";
import { readMachine } from "../machines/rows.ts";
import { load } from "../projects/rows.ts";
import { isMissionRow } from "./containers.ts";
import { sessionOfRequest, stillSeated } from "./session-givable.ts";

// ミッションの証明の発行と、認証の読み手（docs/nd-factory/mission-freedom.md の「証明の発行」）。
// 発行と読みで同じ判定を使い、発行した後にセッションを止めても、残った証明を通さない

// refusal はログにだけ出す理由
export type IssuedMissionToken = { readonly ok: true; readonly sealed: SealedSecrets; readonly writes: readonly TransactItem[] } | { readonly ok: false; readonly refusal: string };

const refused = (refusal: string): IssuedMissionToken => ({ ok: false, refusal });

/** 証明を使えるセッションか。止めている途中と、始める・再開する途中は使えない */
const isLiveMission = (session: SessionContainerRow): boolean => isMissionRow(session) && session.state === "running";

const startedAt = (session: SessionContainerRow): string => session.resumed_at ?? session.created_at;

type Issued = Pick<MissionTokenRow, "machine_id" | "session_started_at">;
/** 行の証明が、今動いている回のセッションに出したものか */
const isSameRun = (row: Issued, session: SessionContainerRow): boolean => row.machine_id === session.machine_id && row.session_started_at === startedAt(session);

/** このマシンで動いているミッションのセッション 1 つの証明を作り、要求の公開鍵で包む。書き込みは、要求の照合と 1 回のトランザクションで確定させる */
export async function issueMissionToken(db: Db, machine: MachineRow, request: z.infer<typeof missionTokensRequest>, nowMs: number): Promise<IssuedMissionToken> {
  const session = await sessionOfRequest(db, machine, request);
  if (session === null || !isLiveMission(session)) return refused("not_live_mission");
  const seated = await stillSeated(db, machine, session);
  if (!seated.ok) return refused(seated.refusal);

  const owner = { user_id: machine.user_id, session_id: session.session_id };
  const secret = newTokenSecret();
  const expiresAtMs = nowMs + MISSION_TOKEN_LIFETIME_MS;
  const issued: MissionToken = { token: `${MISSION_TOKEN_PREFIX}${owner.user_id}.${owner.session_id}.${secret}`, expires_at: new Date(expiresAtMs).toISOString() };

  const read = await load(db, missionTokenCodec, missionTokenKey(owner), "local");
  const earlier = read !== null && isSameRun(read.row, session) ? read.row.tokens : [];
  const next = {
    ...owner,
    machine_id: session.machine_id,
    session_started_at: startedAt(session),
    tokens: [{ secret_sha256: createHash("sha256").update(secret, "utf8").digest("hex"), expires_at: issued.expires_at }, ...earlier].slice(0, MISSION_TOKENS_KEPT),
    expire_at: expireAtSeconds(expiresAtMs),
  };
  const write =
    read === null
      ? putIfAbsent({ table: "local", item: rowToCreate(missionTokenCodec, { ...next, version: 1 }), onConflict: "fail" })
      : replaceRead({ table: "local", codec: missionTokenCodec, read, next: { ...read.row, ...next }, onConflict: "fail" });
  return { ok: true, sealed: await sealCode(request.public_key, JSON.stringify(issued), "mission-token"), writes: [write] };
}

/** 認証の読み手。登録を解除したか止めたマシンと、動いていないか再開し直したセッションの証明は、無いものとして扱う。期限は認証が照らす */
export function createMissionReader(db: Db): AuthReaders["mission"] {
  return async (userId, sessionId) => {
    const row = (await load(db, missionTokenCodec, missionTokenKey({ user_id: userId, session_id: sessionId }), "local"))?.row;
    if (row === undefined) return null;
    const [machine, session] = await Promise.all([readMachine(db, userId, row.machine_id as Id<"mch">), load(db, sessionContainerCodec, sessionContainerKey(row), "local")]);
    if (machine?.state !== "online" || session === null || !isLiveMission(session.row) || !isSameRun(row, session.row)) return null;
    return row.tokens.map((token) => ({ secretSha256: token.secret_sha256, expiresAt: token.expires_at, revokedAt: null }));
  };
}
