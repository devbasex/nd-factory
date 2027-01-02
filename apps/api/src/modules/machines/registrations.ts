import { timingSafeEqual } from "node:crypto";
import { capacityFor } from "@nd-factory/contracts/capacity";
import { registrationClaimRequest, registrationConfirmRequest } from "@nd-factory/contracts/machine-endpoint";
import { readRow } from "@nd-factory/contracts/row-codec";
import { CONFIRM_ATTEMPTS_MAX, type MachineRow, registrationCodec, registrationKey, type RegistrationRow } from "@nd-factory/contracts/rows/local";
import { registrationCode } from "@nd-factory/contracts/tokens";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Clock } from "@nd-factory/core/clock";
import { isSelf, selfIdOf } from "@nd-factory/core/auth";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { verifyBoundProof } from "@nd-factory/core/dpop";
import { newConfirmCode, newId, newTokenSecret, parseId, type Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { distributionKeyOf } from "@nd-factory/core/response-signature";
import { secretShapeIn } from "@nd-factory/core/redact";
import { readContainer } from "../local/containers.ts";
import { type AskAudit, askConversationWrites, conversationOf } from "../local/queue-asks.ts";
import { readSessions } from "../local/rows.ts";
import { failedAtLimit } from "../teams/rules.ts";
import type { MachineDeps } from "./index.ts";
import { runtimeOutdated } from "./limits.ts";
import type { NewMachine } from "./machine-form.ts";
import { machineAuditItem, type MachineEndpointDeps } from "./machine-auth.ts";
import { buildRegister, ownerNameColumn, readMachine, readMachineCount, sha256Hex } from "./rows.ts";

// コマンド 1 つの登録（machine-setup.md の「コマンド 1 つの登録」）。フロントが登録コードと確認コードを作り、マシンは登録コードを Bearer に載せて
// 端末キーで署名した要求を 2 本送る（見つけた・確認）。token は確認コードが合ったときだけ、そのキーに結んで返す。
// 登録コードと確認コードは要約値だけを持ち、ログに出さない

// 登録コードの期限と、期限の後に行を残す長さ
const CODE_LIFETIME_MS = 600_000;
const ROW_KEEP_MS = 86_400_000;

// 並んだ登録や解除で数の行の条件が外れたときに、数を読み直して書く回数の上限（最初の 1 回を含む）
const REGISTER_ATTEMPTS = 3;

const NOT_FOUND = { ok: false, status: 404, reason: "not_found" } as const;
// 確認コードを打つ段でない（まだ見つかっていない・期限切れ・登録が終わったか閉じた）
const NOT_CONFIRMING = { ok: false, status: 409, reason: "registration_not_confirming" } as const;

type CodeParts = { readonly userId: Id<"usr">; readonly machineId: Id<"mch">; readonly secret: string };

// 登録コードの頭の持ち主とマシンの ID と、秘密の部分。形が違えば null
function registrationCodeParts(code: string): CodeParts | null {
  if (!registrationCode.safeParse(code).success) return null;
  const [head, machine, secret] = code.slice("ndfr_".length).split(".");
  const userId = parseId("usr", head ?? "");
  const machineId = parseId("mch", machine ?? "");
  return userId === null || machineId === null || secret === undefined ? null : { userId, machineId, secret };
}

const confirmDigest = (machineId: string, confirm: string): string => sha256Hex(`${machineId}:${confirm}`);

function sameDigest(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

// フロントに出す OS ごとのコマンド。登録のスクリプト nd-setup.sh の取得と SHA-256 の照合・sh での実行を 1 行にする（#1718）。
// nd-setup.sh が決まった版の Node.js と配布物を取って照合するので、PC に Node.js は要らない。値がそろわなければ null
export async function setupCommandsOf(deps: Pick<MachineDeps, "downloads" | "apiUrl" | "responseChain">, code: string): Promise<{ macos: string; linux: string } | null> {
  const setup = deps.downloads?.setup;
  if (deps.downloads === null || setup === undefined || deps.apiUrl === null) return null;
  const pin = deps.responseChain === null ? "" : ` --distribution-key ${await distributionKeyOf(deps.responseChain)}`;
  const fetchPart = `curl -fsSLo nd-setup.sh '${setup.url}'`;
  const run = `sh nd-setup.sh --runtime '${deps.downloads.url}' --api ${deps.apiUrl}${pin} --code ${code}`;
  const check = (tool: string) => `echo '${setup.sha256}  nd-setup.sh' | ${tool} -c -`;
  return { macos: `${fetchPart} && ${check("shasum -a 256")} && ${run}`, linux: `${fetchPart} && ${check("sha256sum")} && ${run}` };
}

async function readRegistration(db: Db, userId: Id<"usr">, machineId: Id<"mch">): Promise<RegistrationRow | null> {
  const raw = await db.get("local", { pk: `USER#${userId}`, sk: `REGISTRATION#${machineId}` }, true);
  if (raw === null) return null;
  const read = readRow(registrationCodec, raw);
  return read.ok ? read.row : null;
}

// ---- 会話の案内で始めた登録（machine-setup.md の「会話の案内で PC を追加する」） ----

type Guide = NonNullable<RegistrationRow["guide"]>;

// 案内しているのが、本人のマシンのミッションのセッションならその場所。違えば undefined で、登録だけを進める（在るか無いかを応答に出さない）
async function ownGuide(db: Db, owner: Id<"usr">, guide: Guide | undefined): Promise<Guide | undefined> {
  if (guide === undefined) return undefined;
  const machineId = guide.machine_id as Id<"mch">;
  const machine = await readMachine(db, owner, machineId);
  if (machine === null || machine.state === "deleted") return undefined;
  const container = await readContainer(db, machineId, guide.session_id);
  return container?.consultation?.mission === true ? guide : undefined;
}

/** 会話へ送る文。PC の名前は PC が知らせた値なので、1 行にし、秘密の形なら出さない。登録コードと確認コードは持たない */
function connectedText(machine: Pick<MachineRow, "machine_id" | "name">, webOrigin: string | null): string {
  const name = secretShapeIn(machine.name) === null ? `「${machine.name.replace(/[\p{C}\p{Z}「」]+/gu, " ").trim()}」` : "";
  const auth = `${webOrigin?.replace(/\/+$/, "") ?? ""}/me?${new URLSearchParams({ item: "auth", machine: machine.machine_id })}`;
  return `PC${name}が nd-factory につながりました。PC を追加する案内の続きとして、つながったことを利用者に伝え、次の NDF の認証を案内してください。NDF の認証を開くリンク: ${auth}`;
}

/** 最初につながったマシンの登録を案内していた会話への知らせ。writes は最初のハートビートと同じトランザクションで書き、notified は起こすマシン */
export async function connectedNotice(db: Db, machine: MachineRow, notice: { readonly clock: Clock; readonly webOrigin: string | null; readonly audit: AskAudit }): Promise<{ readonly writes: readonly TransactItem[]; readonly notified: Id<"mch"> | null }> {
  const none = { writes: [], notified: null };
  const guide = (await readRegistration(db, machine.user_id as Id<"usr">, machine.machine_id as Id<"mch">))?.guide;
  if (guide === undefined) return none;
  const machineId = guide.machine_id as Id<"mch">;
  const container = await readContainer(db, machineId, guide.session_id);
  if (container === null) return none;
  const conversation = conversationOf(container, await readSessions(db, machineId), notice.clock.epochMs());
  if (conversation === null) return none;
  return { writes: askConversationWrites({ machineId, conversation, text: connectedText(machine, notice.webOrigin), origin: "machine_added", clock: notice.clock, audit: notice.audit }), notified: machineId };
}

// 呼んだ人を持ち主にして、登録コード・確認コード・OS ごとのコマンドを返す。どれもこの 1 回だけ返す
export function machineRegistrationsCreateHandler(deps: MachineDeps): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    const owner = selfIdOf(ctx.principal);
    const count = await readMachineCount(ctx.db, owner);
    if (count !== null && count.active >= deps.limits.maxMachinesPerUser) return { result: failedAtLimit(409, "machine_limit_reached", count.active, deps.limits.maxMachinesPerUser), writes: [] };
    const guide = await ownGuide(ctx.db, owner, (item as { readonly guide?: Guide }).guide);
    const machineId = newId("mch", ctx.clock);
    const secret = newTokenSecret();
    const confirm = newConfirmCode();
    const code = `ndfr_${owner}.${machineId}.${secret}`;
    const nowMs = ctx.clock.epochMs();
    const expiresAt = new Date(nowMs + CODE_LIFETIME_MS).toISOString();
    const row: Omit<RegistrationRow, "incarnation" | "schema_version"> = {
      version: 1,
      user_id: owner,
      machine_id: machineId,
      ...(await ownerNameColumn(ctx.db, owner)),
      code_sha256: sha256Hex(secret),
      confirm_sha256: confirmDigest(machineId, confirm),
      state: "waiting",
      ...(guide === undefined ? {} : { guide }),
      failed_attempts: 0,
      expires_at: expiresAt,
      created_at: ctx.clock.iso(),
      expire_at: Math.floor((nowMs + CODE_LIFETIME_MS + ROW_KEEP_MS) / 1000),
    };
    return {
      result: { ok: true, item: { machine_id: machineId, code, confirm_code: confirm, commands: await setupCommandsOf(deps, code), expires_at: expiresAt } },
      writes: [putIfAbsent({ table: "local", item: rowToCreate(registrationCodec, row), onConflict: "fail" })],
    };
  };
}

// フロントの進み。期限は待っている・見つかった間だけ効く。登録の後は、マシンが Docker の様子を知らせたら動作環境の確認へ進む
function stepOf(row: RegistrationRow, machine: MachineRow | null, nowMs: number): string {
  if (row.state === "waiting" || row.state === "found") return nowMs > Date.parse(row.expires_at) ? "expired" : row.state;
  if (row.state === "declined" || row.state === "failed") return row.state;
  return machine?.containers === undefined ? "installing" : "ready";
}

export function machineRegistrationsGetHandler(deps: MachineDeps): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    if (!isSelf(ctx.principal)) return { result: NOT_FOUND, writes: [] };
    const owner = ctx.principal.userId;
    const machineId = parseId("mch", String((item as Record<string, unknown>)["machine_id"]));
    const row = machineId === null ? null : await readRegistration(ctx.db, owner, machineId);
    if (row === null) return { result: NOT_FOUND, writes: [] };
    const target = (row.existing_machine_id ?? row.machine_id) as Id<"mch">;
    const machine = row.state === "confirmed" || row.state === "updated" ? await readMachine(ctx.db, owner, target) : null;
    return {
      result: {
        ok: true,
        item: {
          machine_id: row.machine_id,
          step: stepOf(row, machine, ctx.clock.epochMs()),
          name: row.name ?? null,
          os: row.os ?? null,
          update: row.existing_machine_id !== undefined,
          attempts_left: CONFIRM_ATTEMPTS_MAX - row.failed_attempts,
          containers: machine?.containers ?? null,
          runtime_outdated: machine === null ? false : runtimeOutdated(machine, deps.limits.minRuntimeVersion),
          expires_at: row.expires_at,
        },
      },
      writes: [],
    };
  };
}

// 見つかったマシンの確認コードを作り直して返す。フロントを読み直して確認コードが消えた人が、同じ登録を続けるために呼ぶ。
// 前の確認コードは使えなくなる。違えた回数は戻さないので、試せる回数は 1 回の登録で 3 回のまま
export function machineRegistrationsConfirmCodeHandler(): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    const owner = selfIdOf(ctx.principal);
    const machineId = parseId("mch", String((item as Record<string, unknown>)["machine_id"]));
    const row = machineId === null ? null : await readRegistration(ctx.db, owner, machineId);
    if (row === null) return { result: NOT_FOUND, writes: [] };
    if (stepOf(row, null, ctx.clock.epochMs()) !== "found") return { result: NOT_CONFIRMING, writes: [] };
    const confirm = newConfirmCode();
    return {
      result: { ok: true, item: { machine_id: row.machine_id, confirm_code: confirm } },
      writes: [updateRegistration(row, { confirm_sha256: confirmDigest(row.machine_id, confirm) })],
      // 端末の確認と並んだら、登録の段が進んだものとして断る
      conflicts: [{ result: NOT_CONFIRMING }],
    };
  };
}

// ---- エンドポイント machine の 2 つの経路 ----

export const REGISTRATION_CLAIM_OPERATION = "machine.registrations.create";
export const REGISTRATION_CONFIRM_OPERATION = "machine.registration_confirmations.create";

export type RegistrationInput = {
  readonly operation: string;
  readonly code: string;
  readonly proof: string | null;
  readonly url: string;
  readonly body: Uint8Array;
  readonly requestNonce: string | null;
  readonly requestId: string;
  readonly log: Logger;
};

export type RegistrationReply = { readonly status: number; readonly body: Record<string, unknown> };

const reject = (status: number, reason: string, more: Record<string, unknown> = {}): RegistrationReply => ({ status, body: { type: "about:blank", status, reason, ...more } });
const INVALID = reject(401, "registration_invalid");
const CLOSED = reject(409, "registration_closed");

// 行の版を条件に、列を書き換える書き込み
function updateRegistration(row: RegistrationRow, set: Readonly<Record<string, unknown>>): TransactItem {
  return {
    table: "local",
    op: "update",
    key: registrationKey(row),
    update: [...Object.entries(set).map(([path, value]) => ({ kind: "set" as const, path, value })), { kind: "increment", path: "version", by: 1 }],
    condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
    onConflict: "fail",
  };
}

export async function registrationRequest(input: RegistrationInput, deps: MachineEndpointDeps): Promise<RegistrationReply> {
  const nowMs = deps.clock.epochMs();
  const parts = registrationCodeParts(input.code);
  const proof = await verifyBoundProof({ bearer: input.code, proof: input.proof, method: "POST", url: input.url, body: input.body, requestNonce: input.requestNonce, nowMs });
  if (!proof.ok) return proof.detail === undefined ? INVALID : reject(401, "registration_invalid", { detail: proof.detail });
  const row = parts === null ? null : await readRegistration(deps.db, parts.userId, parts.machineId);
  // 無いコード・秘密の違うコード（持ち主の部分を書き換えたものを含む）は、どれも同じ拒みにする
  if (parts === null || row === null || !sameDigest(sha256Hex(parts.secret), row.code_sha256)) return INVALID;
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(input.body).toString("utf8"));
  } catch {
    return reject(400, "body_not_json");
  }
  if (input.operation === REGISTRATION_CLAIM_OPERATION) return await claim(row, parts, json, proof, deps, nowMs, input.log);
  return await confirm(row, parts, json, proof.jkt, deps, nowMs, input);
}

async function claim(row: RegistrationRow, parts: CodeParts, json: unknown, proof: { jkt: string; jwk: Record<string, unknown> }, deps: MachineEndpointDeps, nowMs: number, log: Logger): Promise<RegistrationReply> {
  const parsed = registrationClaimRequest.safeParse(json);
  if (!parsed.success) return reject(400, "body_invalid");
  const body = parsed.data;
  const jwk = body.registration_jwk;
  if (!["kty", "crv", "x", "y"].every((name) => jwk[name] === proof.jwk[name])) return INVALID;
  if (nowMs > Date.parse(row.expires_at)) return CLOSED;
  // 同じキーの送り直しは、同じ答えを返す。ほかのキーが先に見つけたコードは使用済み
  if (row.state === "found" && row.fingerprint !== proof.jkt) return CLOSED;
  if (row.state !== "waiting" && row.state !== "found") return CLOSED;
  const existing = body.existing_machine_id === undefined ? null : await readMachine(deps.db, parts.userId, body.existing_machine_id as Id<"mch">);
  const update = existing !== null && existing.state !== "deleted" && existing.fingerprint === proof.jkt;
  const account = row.owner_name ?? "";
  if (row.state === "found") return { status: 200, body: { account, update: row.existing_machine_id !== undefined } };
  const outcome = await writeAtomically(
    deps.db,
    [updateRegistration(row, { state: "found", fingerprint: proof.jkt, name: body.name, os: body.os, ...(update ? { existing_machine_id: existing.machine_id } : {}) })],
    log,
  );
  if (!outcome.ok) return CLOSED;
  log.info("登録するマシンが見つかった", { machine_id: row.machine_id, update });
  return { status: 200, body: { account, update } };
}

async function confirm(row: RegistrationRow, parts: CodeParts, json: unknown, jkt: string, deps: MachineEndpointDeps, nowMs: number, input: RegistrationInput): Promise<RegistrationReply> {
  const parsed = registrationConfirmRequest.safeParse(json);
  if (!parsed.success) return reject(400, "body_invalid");
  if (row.state !== "found" || row.fingerprint !== jkt || nowMs > Date.parse(row.expires_at)) return row.fingerprint === undefined || row.fingerprint === jkt ? CLOSED : INVALID;
  const { log } = input;
  const code = parsed.data.confirm_code;
  if (code === null) {
    const outcome = await writeAtomically(deps.db, [updateRegistration(row, { state: "declined" })], log);
    log.info("端末で登録を断った", { machine_id: row.machine_id });
    return outcome.ok ? { status: 200, body: { result: "declined" } } : CLOSED;
  }
  if (!sameDigest(confirmDigest(row.machine_id, code), row.confirm_sha256)) return await countMismatch(row, deps.db, log);
  if (row.existing_machine_id !== undefined) {
    const outcome = await writeAtomically(deps.db, [updateRegistration(row, { state: "updated" })], log);
    log.info("登録済みのマシンを更新した", { machine_id: row.existing_machine_id });
    return outcome.ok ? { status: 200, body: { result: "updated" } } : CLOSED;
  }
  return await registerMachine(row, parts, jkt, deps, nowMs, input);
}

/** 確認コードの違いを数える。上限に達したら、登録コードごと閉じる */
async function countMismatch(row: RegistrationRow, db: Db, log: Logger): Promise<RegistrationReply> {
  const failed = row.failed_attempts + 1;
  const isLast = failed >= CONFIRM_ATTEMPTS_MAX;
  const outcome = await writeAtomically(db, [updateRegistration(row, { failed_attempts: failed, ...(isLast ? { state: "failed" } : {}) })], log);
  log.warn("確認コードが違う", { machine_id: row.machine_id, failed });
  return !outcome.ok || isLast ? CLOSED : reject(409, "confirm_code_mismatch", { attempts_left: CONFIRM_ATTEMPTS_MAX - failed });
}

/** 確認の済んだ新しいマシンを登録し、端末キーに結んだ token を返す */
async function registerMachine(row: RegistrationRow, parts: CodeParts, jkt: string, deps: MachineEndpointDeps, nowMs: number, input: RegistrationInput): Promise<RegistrationReply> {
  const { log } = input;
  const limit = deps.limits.maxMachinesPerUser;
  const limitReached = (active: number) => reject(409, "machine_limit_reached", { capacity: capacityFor("machine_limit_reached", active, limit) });
  const secret = newTokenSecret();
  const machine: NewMachine = {
    version: 1,
    user_id: parts.userId,
    machine_id: parts.machineId,
    ...(row.owner_name === undefined ? {} : { owner_name: row.owner_name }),
    name: row.name ?? "machine",
    fingerprint: jkt,
    token_sha256: { current: sha256Hex(secret), retired: [] },
    recent_jtis: [],
    state: "pending",
    created_at: new Date(nowMs).toISOString(),
  };
  const audit = machineAuditItem(deps, { userId: parts.userId, machineId: parts.machineId, requestId: input.requestId, operation: input.operation, status: 200, reasons: [], outcome: "ok" });
  for (let attempt = 0; attempt < REGISTER_ATTEMPTS; attempt += 1) {
    const count = await readMachineCount(deps.db, parts.userId);
    if (count !== null && count.active >= limit) return limitReached(count.active);
    const register = buildRegister({ row: machine, count, maxMachines: limit });
    const outcome = await writeAtomically(deps.db, [updateRegistration(row, { state: "confirmed" }), ...register, audit], log);
    if (outcome.ok) {
      log.info("コマンド 1 つの登録でマシンを登録した", { machine_id: parts.machineId });
      return { status: 200, body: { result: "registered", token: `ndfm_${parts.userId}.${parts.machineId}.${secret}` } };
    }
    // 0 は登録の行（並んだ確認）、2 は数の行、3 は止めたキー。数の行だけは、並んだ登録が先に行を作っただけのことがあるので、読み直して組み直す
    const index = outcome.failed[0]?.index;
    if (index === 3) return reject(409, "machine_key_retired");
    if (index !== 2) return CLOSED;
  }
  // 最後の書き込みも、数が上限に達していて外れた
  return limitReached(limit);
}
