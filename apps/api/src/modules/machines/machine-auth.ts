import { auditItem, isAuditKept, type AuditEntry } from "@nd-factory/core/audit";
import type { Clock } from "@nd-factory/core/clock";
import { cond, writeAtomically, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { verifyDpopRequest, type DpopNotice, type DpopPort, type DpopRejectReason, type DpopRequest, type DpopSubject } from "@nd-factory/core/dpop";
import type { ResponseSigner } from "@nd-factory/core/response-signature";
import { newId, parseId, type Id } from "@nd-factory/core/ids";
import type { LogContext, Logger } from "@nd-factory/core/log";
import type { AuditBrowser, AuditGithub, AuditPlacedPlugins } from "@nd-factory/contracts/rows/audit";
import { machineToken } from "@nd-factory/contracts/tokens";
import { operationByName } from "@nd-factory/contracts/operations";
import { machineKey, type MachineRow } from "@nd-factory/contracts/rows/local";
import type { MachineDeps } from "./index.ts";
import { timingSafeEqual } from "node:crypto";
import { buildKeyRetire, decodeJtis, fitsStoredJti, readMachine, sha256Hex, type MachineAccept } from "./rows.ts";
import type { FeatureFlags } from "../saas/flags.ts";
import type { Refusal, RefusalCounts } from "./refusals.ts";

// エンドポイント machine の照合（HTTP の要求と WebSocket の $connect の両方から呼ぶ）。
// token の頭から持ち主とマシンの ID を読み、マシンの行を 1 回で引き、DPoP の判定表（verifyDpopRequest）に当てる。
// 拒むときはマシンの行を書かない。止める行（11・12）だけが止める書き込みを書く。持ち主へ結べる拒みは、持ち主の操作の記録へ残す

// エンドポイント machine の要求の処理が使う依存。手元のマシンの 4 つの操作の依存に、表・時計・ログ・WebSocket の端点を足したもの
export type MachineEndpointDeps = MachineDeps & {
  readonly db: Db;
  readonly clock: Clock;
  readonly logFor: (context: LogContext) => Logger;
  // WebSocket API の URL（応答の socket_url）。無ければ載せない
  readonly socketUrl: string | null;
  // フロントの URL。共有文書の URL に使う。無ければ、共有文書の置き場を伝えず、エラーのログに残す（createMachineHandler）
  readonly webOrigin: string | null;
  // 応答に署名する関数。無ければ署名しない
  readonly signResponse?: ResponseSigner;
  // ハートビートの応答に載せる、マシンの持ち主に効くフィーチャートグル（#1750）。無ければ載せず、nd ランタイムは Off として扱う
  readonly featureFlags?: FeatureFlags;
  // 照合を通った後に断った要求の件数。関数の実行環境ごとに 1 つ
  readonly refusals: RefusalCounts;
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
  // 操作の記録に載せる操作の名前（$connect は null）
  readonly operation: string | null;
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

type MachineAuthRejected = {
  readonly ok: false;
  readonly status: 401;
  readonly reason: DpopRejectReason;
  readonly row: number;
  readonly detail?: "clock_skew";
  // 10 の行で応答のヘッダに返す今のサーバーの nonce
  readonly nonce?: string;
  // 照合の元にした行から決まった持ち主とマシン。決まらない要求（token の形が違う・行が無い）と、token の秘密も登録したキーの署名も確かめられない拒みは null
  readonly principal: { readonly userId: Id<"usr">; readonly machineId: Id<"mch"> } | null;
};

export type MachineAuth = MachineAuthOk | MachineAuthRejected;

// 登録の token の期限（最後のハートビートから 90 日）
const TOKEN_LIFETIME_MS = 90 * 86_400_000;

// token の頭の持ち主とマシンの ID。形が違えば null
function machineIdsOf(token: string): { readonly userId: Id<"usr">; readonly machineId: Id<"mch"> } | null {
  if (!machineToken.safeParse(token).success) return null;
  const [head, machine] = token.slice("ndfm_".length).split(".");
  const userId = parseId("usr", head ?? "");
  const machineId = parseId("mch", machine ?? "");
  return userId === null || machineId === null ? null : { userId, machineId };
}

// 止めた状態にし、そのキーを止めたキーとして控える条件付きの書き込み。読んだ版のままで、登録解除していないときだけ書く。条件に外れたら false
async function suspendMachine(db: Db, row: MachineRow, nowMs: number, log?: Logger): Promise<boolean> {
  const outcome = await writeAtomically(
    db,
    [
      {
        table: "local",
        op: "update",
        key: machineKey(row),
        update: [
          { kind: "set", path: "state", value: "suspended" },
          { kind: "set", path: "suspended_at", value: new Date(nowMs).toISOString() },
          { kind: "set", path: "suspend_reason", value: "token_reused" },
          { kind: "increment", path: "version", by: 1 },
        ],
        condition: cond.and(cond.exists("pk"), cond.eq("version", row.version), cond.ne("state", "deleted"), cond.ne("state", "suspended")),
        onConflict: "fail",
      },
      ...(row.state === "pending" ? [] : [buildKeyRetire(row.fingerprint)]),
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

// 操作の記録の 1 行（入口 machine。主体は持ち主のマシン）。本文・token は載せない。
// system は、マシンの要求を受けてサーバーが自分で行ったこと（同じ問いへの前の答えの送り直し）の行で、主体を system にし、プロジェクトの区切りに残す
function machineAuditEntry(
  deps: Pick<MachineEndpointDeps, "clock">,
  input: { userId: Id<"usr">; machineId: Id<"mch">; requestId: string; operation: string | null; status: number; reasons: readonly string[]; outcome: "ok" | "rejected"; targetIds?: Readonly<Record<string, unknown>>; conversationRole?: "organizer" | "butler"; itemIndex?: number; system?: { readonly projectId: Id<"prj"> }; github?: AuditGithub; browser?: AuditBrowser; placedPlugins?: AuditPlacedPlugins; at?: string; count?: number },
): AuditEntry {
  const principal = input.system === undefined ? { kind: "machine" as const, userId: input.userId, machineId: input.machineId } : { kind: "system" as const };
  return {
    auditId: newId("aud", deps.clock),
    requestId: input.requestId,
    at: input.at ?? deps.clock.iso(),
    actor: { principal, mcpClientName: null, ...(input.conversationRole === undefined ? {} : { conversationRole: input.conversationRole }) },
    channel: "machine",
    operation: input.operation,
    targetIds: { machine_id: input.machineId, ...input.targetIds },
    projectId: input.system?.projectId ?? null,
    result: { outcome: input.outcome, status: input.status, reasons: input.reasons },
    itemIndex: input.itemIndex ?? null,
    ...(input.github === undefined ? {} : { github: input.github }),
    ...(input.browser === undefined ? {} : { browser: input.browser }),
    ...(input.placedPlugins === undefined ? {} : { placedPlugins: input.placedPlugins }),
    ...(input.count === undefined ? {} : { count: input.count }),
  };
}

type MachineAudit = Parameters<typeof machineAuditEntry>[1];

const operationOf = ({ operation }: MachineAudit) => (operation === null ? null : (operationByName(operation) ?? null));

export const machineAuditItem = (deps: Pick<MachineEndpointDeps, "clock">, input: MachineAudit): TransactItem => auditItem(machineAuditEntry(deps, input), operationOf(input), deps.clock);

/** 要求そのものの記録。残さないと決まった要求（isAuditKept）では空。marks は、操作の表に無い WebSocket の接続だけが渡す */
export function keptMachineAudit(deps: Pick<MachineEndpointDeps, "clock">, input: MachineAudit, marks: Parameters<typeof isAuditKept>[1] = operationOf(input)): readonly TransactItem[] {
  const entry = machineAuditEntry(deps, input);
  return isAuditKept(entry, marks) ? [auditItem(entry, operationOf(input), deps.clock)] : [];
}

// token の秘密の部分が、このマシンへ発行した値（使用中・送った未使用・退いた値）のどれかと合うか。
// 公開鍵はだれでも proof のヘッダに入れられるので、本人と確かめる手がかりは token の秘密か登録したキーの署名だけ
function holdsIssuedToken(row: MachineRow, token: string): boolean {
  const cut = token.lastIndexOf(".");
  if (cut === -1) return false;
  const digest = Buffer.from(sha256Hex(token.slice(cut + 1)), "hex");
  const issued = [row.token_sha256.current, row.token_sha256.sent, ...row.token_sha256.retired].filter((value): value is string => value !== undefined);
  // どの候補にも当てて比べ、どれに合ったかで時間が変わらないようにする
  return issued.map((value) => timingSafeEqual(digest, Buffer.from(value, "hex"))).some(Boolean);
}

// 拒んだ要求を持ち主へ結べるか。6 の行から後は、登録したキーで署名を検証できた proof が付いている（4 の行でキーを照らし、5 の行で署名を検証した後）。
// それより前の行（2 の行を含む）は、token の秘密を持つときだけ結ぶ。公開鍵だけで結ぶと、偽の token で持ち主の記録を増やせる
function attributable(row: MachineRow, token: string, verdictRow: number): boolean {
  return verdictRow >= 6 || holdsIssuedToken(row, token);
}

// 持ち主へ結べる拒みは、HTTP の要求でも WebSocket の $connect でも、要求ごとに持ち主の操作の記録へ 1 行残す（Value 4。断った要求は、定期の通信でも残す）。
// 判定表の「通知」の列の行（3〜7・9〜12）は、port.notify から書く。通知の仕組み（notices）がまだ無いので、持ち主の操作の記録を通知の代わりの置き場にする。
// 判定表の間引き（1 時間に 1 回まで・10 回を超えたら）は通知を送る回数の決まりで、記録の行は間引かない（記録は要求ごとに残す決まりのため）。間引きは通知の仕組みができた後に通知の側で掛ける

export async function authenticateMachine(input: MachineRequestInput, deps: MachineEndpointDeps): Promise<MachineAuth> {
  // 照合が最後に読んだマシンの行（止める書き込みと、通ったときの書き込みの元になる）
  const seen: { row: MachineRow | null; recorded: boolean } = { row: null, recorded: false };
  const ids = machineIdsOf(input.token);
  const record = async (row: MachineRow, reasons: readonly string[]): Promise<void> => {
    seen.recorded = true;
    await writeRejectRecord(deps, { userId: row.user_id as Id<"usr">, machineId: row.machine_id as Id<"mch">, requestId: input.requestId, operation: input.operation, status: 401, reasons }, input.log);
  };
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
      const done = await suspendMachine(deps.db, row, deps.clock.epochMs(), input.log);
      if (!done) return "conflict";
      input.log.warn("マシンを止めた", { machine_id: row.machine_id, reason });
      return "done";
    },
    async notify(_subject: DpopSubject, notice: DpopNotice) {
      input.log.warn("手元のマシンの要求を拒んだ", { machine_id: ids?.machineId ?? null, row: notice.row, reason: notice.reason, throttle: notice.throttle });
      const row = seen.row;
      if (row === null || !attributable(row, input.token, notice.row)) return;
      // 11・12 の行は止めた後に呼ばれる。止めた理由 token_reused も残す
      await record(row, notice.row >= 11 ? [notice.reason, "token_reused"] : [notice.reason]);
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
    // 受けた時刻を付けて控えた jti が行の形の上限を超えるなら、proof の形が壊れているものとして拒む（マシンの行は変えない）。
    // token と登録したキーの署名の照合は通っているので、持ち主へ結んで操作の記録には残す（Value 4）
    if (!fitsStoredJti(verdict.accept.jti, deps.clock.epochMs())) {
      await record(row, ["dpop_invalid"]);
      return { ok: false, status: 401, reason: "dpop_invalid", row: 5, principal: ids };
    }
    return { ok: true, userId: ids.userId, machineId: ids.machineId, row, accept: verdict.accept };
  }
  const row = seen.row;
  const principal = ids !== null && row !== null && attributable(row, input.token, verdict.row) ? ids : null;
  // 通知の列が「しない」の行（2・8 の行）も、持ち主へ結べる拒みは記録に残す
  if (principal !== null && row !== null && !seen.recorded) await record(row, [verdict.reason]);
  return { ...verdict, principal };
}

// 拒んだ要求を持ち主の操作の記録へ残し、書けたかを返す（本文・token は載せない）。書けなくても要求の応答は変えない
async function writeRejectRecord(deps: MachineEndpointDeps, refused: Omit<MachineAudit, "outcome">, log: Logger): Promise<boolean> {
  try {
    return (await writeAtomically(deps.db, [machineAuditItem(deps, { ...refused, outcome: "rejected" })], log)).ok;
  } catch (error) {
    log.warn("拒んだ要求の記録を書けない", { error: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}

/** 照合を通った後に断った要求を、持ち主の操作の記録へ残す。断られ続けても行が要求の数だけ増えないよう、続く分は件数にまとめる */
export async function recordRefusal(deps: MachineEndpointDeps, auth: MachineAuthOk, refused: Pick<Refusal, "requestId" | "operation" | "status" | "reasons">, log: Logger): Promise<void> {
  const refusal = { userId: auth.userId, machineId: auth.machineId, at: deps.clock.iso(), ...refused };
  await deps.refusals.record(refusal, deps.clock.epochMs(), (first, count) => writeRejectRecord(deps, count === 1 ? first : { ...first, count }, log));
}

// 接続を扱う依存の型の再公開（socket.ts と index.ts が使う）
