import { auditItem, type AuditEntry } from "@nd-factory/core/audit";
import type { Clock } from "@nd-factory/core/clock";
import { cond, writeAtomically, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db, RowKey } from "@nd-factory/core/db";
import { verifyDpopRequest, type DpopNotice, type DpopPort, type DpopRejectReason, type DpopRequest, type DpopSubject } from "@nd-factory/core/dpop";
import { newId, parseId, type Id } from "@nd-factory/core/ids";
import type { LogContext, Logger } from "@nd-factory/core/log";
import { machineToken } from "@nd-factory/contracts/tokens";
import { operationByName } from "@nd-factory/contracts/operations";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { MachineDeps } from "./index.ts";
import type { ConnectionApi } from "../local/wake.ts";
import { decodeJtis, readMachine, type MachineAccept } from "./rows.ts";

// エンドポイント machine の照合（HTTP の要求と WebSocket の $connect の両方から呼ぶ）。
// token の頭から持ち主とマシンの ID を読み、マシンの行を 1 回で引き、DPoP の判定表（verifyDpopRequest）に当てる。
// 拒むときは書かない。止める行（11・12）だけが、止める書き込みと持ち主の操作の記録を書く

// エンドポイント machine の要求の処理が使う依存。手元のマシンの 4 つの操作の依存に、表・時計・ログ・WebSocket の端点を足したもの
export type MachineEndpointDeps = MachineDeps & {
  readonly db: Db;
  readonly clock: Clock;
  readonly logFor: (context: LogContext) => Logger;
  // WebSocket API の URL（応答の socket_url）。無ければ載せない
  readonly socketUrl: string | null;
};

export type MachineRequestInput = {
  readonly token: string;
  readonly proof: string | null;
  readonly method: string;
  readonly url: string;
  // 受けたままの本文のバイト列（$connect では空）
  readonly body: Uint8Array;
  readonly requestNonce: string | null;
  readonly requestId: string;
  readonly log: Logger;
};

export type MachineAuthOk = {
  readonly ok: true;
  readonly userId: Id<"usr">;
  readonly machineId: Id<"mch">;
  // 照合の元にしたマシンの行（この行の版を条件に書く）
  readonly row: MachineRow;
  readonly accept: MachineAccept;
};

export type MachineAuthRejected = {
  readonly ok: false;
  readonly status: 401;
  readonly reason: DpopRejectReason;
  readonly row: number;
  readonly detail?: "clock_skew";
  // 10 の行で応答のヘッダに返す今のサーバーの nonce
  readonly nonce?: string;
  // 照合の元にした行から決まった持ち主とマシン。決まらない要求（token の形が違う・行が無い）と、まだ信用できない拒み（1〜8 の行）は null
  readonly principal: { readonly userId: Id<"usr">; readonly machineId: Id<"mch"> } | null;
};

export type MachineAuth = MachineAuthOk | MachineAuthRejected;

// 登録の token の期限（最後のハートビートから 90 日）
const TOKEN_LIFETIME_MS = 90 * 86_400_000;

// token の頭の持ち主とマシンの ID。形が違えば null
export function machineIdsOf(token: string): { readonly userId: Id<"usr">; readonly machineId: Id<"mch"> } | null {
  if (!machineToken.safeParse(token).success) return null;
  const [head, machine] = token.slice("ndfm_".length).split(".");
  const userId = parseId("usr", head ?? "");
  const machineId = parseId("mch", machine ?? "");
  return userId === null || machineId === null ? null : { userId, machineId };
}

// 止めた状態にする条件付きの書き込み。読んだ版のままで、登録解除していないときだけ書く。条件に外れたら false
export async function suspendMachine(db: Db, key: RowKey, expectedVersion: number, nowMs: number, log?: Logger): Promise<boolean> {
  const outcome = await writeAtomically(
    db,
    [
      {
        table: "local",
        op: "update",
        key,
        update: [
          { kind: "set", path: "state", value: "suspended" },
          { kind: "set", path: "suspended_at", value: new Date(nowMs).toISOString() },
          { kind: "set", path: "suspend_reason", value: "token_reused" },
          { kind: "increment", path: "version", by: 1 },
        ],
        condition: cond.and(cond.exists("pk"), cond.eq("version", expectedVersion), cond.ne("state", "deleted"), cond.ne("state", "suspended")),
        onConflict: "fail",
      },
    ],
    log,
  );
  return outcome.ok;
}

// 本文の JSON から、登録待ちのマシンの最初のハートビートが持つ公開鍵だけを読む（照合は本文を JSON として使う前に、この値と proof の鍵を照らす）
function registrationJwkOf(body: Uint8Array): DpopRequest["registrationJwk"] {
  if (body.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(body).toString("utf8"));
    const jwk = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>)["registration_jwk"] : undefined;
    return jwk !== null && typeof jwk === "object" && !Array.isArray(jwk) ? (jwk as DpopRequest["registrationJwk"]) : undefined;
  } catch {
    return undefined;
  }
}

function subjectOf(row: MachineRow): DpopSubject {
  const base = row.last_heartbeat_at ?? row.created_at;
  return {
    state: row.state,
    tokenExpiresAtMs: row.state === "pending" ? null : Date.parse(base) + TOKEN_LIFETIME_MS,
    jkt: row.fingerprint,
    tokens: { current: row.token_sha256.current, unused: row.token_sha256.sent ?? null, retired: row.token_sha256.retired },
    serverNonce: row.server_nonce ?? null,
    jtis: decodeJtis(row.recent_jtis),
  };
}

// 操作の記録の 1 行（入口 machine。主体は持ち主のマシン）。本文・token は載せない
export function machineAuditEntry(deps: Pick<MachineEndpointDeps, "clock">, input: { userId: Id<"usr">; machineId: Id<"mch">; requestId: string; operation: string | null; status: number; reasons: readonly string[]; outcome: "ok" | "rejected" }): AuditEntry {
  return {
    auditId: newId("aud", deps.clock),
    requestId: input.requestId,
    at: deps.clock.iso(),
    actor: { principal: { kind: "machine", userId: input.userId, machineId: input.machineId }, mcpClientName: null },
    channel: "machine",
    operation: input.operation,
    targetIds: { machine_id: input.machineId },
    projectId: null,
    result: { outcome: input.outcome, status: input.status, reasons: input.reasons },
    itemIndex: null,
  };
}

export function machineAuditItem(deps: Pick<MachineEndpointDeps, "clock">, input: Parameters<typeof machineAuditEntry>[1]): TransactItem {
  const op = input.operation === null ? null : (operationByName(input.operation) ?? null);
  return auditItem(machineAuditEntry(deps, input), op, deps.clock);
}

// 通知の間引き always の行（9・11・12）だけ、持ち主の操作の記録へ残す。ほかの行の 401 は、要求ごとの記録の 1 行が残す
// （通知の仕組み notices がまだ無い。できた後に持ち主の通知先へ足す）

export async function authenticateMachine(input: MachineRequestInput, deps: MachineEndpointDeps): Promise<MachineAuth> {
  // 照合が最後に読んだマシンの行（止める書き込みと、通ったときの書き込みの元になる）
  const seen: { row: MachineRow | null } = { row: null };
  const ids = machineIdsOf(input.token);
  const port: DpopPort = {
    async load(token) {
      const parsed = machineIdsOf(token);
      if (parsed === null) return null;
      seen.row = await readMachine(deps.db, parsed.userId, parsed.machineId);
      return seen.row === null ? null : subjectOf(seen.row);
    },
    async suspend(_subject, reason) {
      const row = seen.row;
      if (row === null) return "conflict";
      const done = await suspendMachine(deps.db, { pk: `USER#${row.user_id}`, sk: `MACHINE#${row.machine_id}` }, row.version, deps.clock.epochMs(), input.log);
      if (!done) return "conflict";
      input.log.warn("マシンを止めた", { machine_id: row.machine_id, reason });
      await writeSuspendRecord(deps, row, input.requestId, reason, input.log);
      return "done";
    },
    async notify(_subject: DpopSubject, notice: DpopNotice) {
      input.log.warn("手元のマシンの要求を拒んだ", { machine_id: ids?.machineId ?? null, row: notice.row, reason: notice.reason });
    },
  };
  const request: DpopRequest = {
    token: input.token,
    proof: input.proof,
    method: input.method,
    url: input.url,
    body: input.body,
    requestNonce: input.requestNonce,
    registrationJwk: registrationJwkOf(input.body),
  };
  const verdict = await verifyDpopRequest(request, port, { clock: deps.clock, log: input.log });
  if (verdict.ok) {
    const row = seen.row;
    if (row === null || ids === null) throw new Error("照合を通ったのにマシンの行が無い");
    return { ok: true, userId: ids.userId, machineId: ids.machineId, row, accept: verdict.accept };
  }
  // 主体は、token の秘密か登録したキーの証明が済んだ後の拒み（2 の行と 9〜12 の行）だけ持ち主へ結ぶ。それより前の拒みで持ち主の記録へ書くと、偽の token で他人の記録を増やせる
  const attributable = ids !== null && seen.row !== null && (verdict.row === 2 || verdict.row >= 9);
  return { ...verdict, principal: attributable ? ids : null };
}

// 止めたことを持ち主の操作の記録へ残す（理由は token_reused）。書けなくても要求の応答は変えない
async function writeSuspendRecord(deps: MachineEndpointDeps, row: MachineRow, requestId: string, reason: string, log: Logger): Promise<void> {
  try {
    const item = machineAuditItem(deps, { userId: row.user_id as Id<"usr">, machineId: row.machine_id as Id<"mch">, requestId, operation: null, status: 401, reasons: [reason], outcome: "rejected" });
    await writeAtomically(deps.db, [item], log);
  } catch (error) {
    log.warn("止めた記録を書けない", { error: error instanceof Error ? error.name : "unknown" });
  }
}

// 接続を扱う依存の型の再公開（socket.ts と index.ts が使う）
export type { ConnectionApi };
