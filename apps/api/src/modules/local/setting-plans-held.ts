import { FEATURE_DISABLED } from "@nd-factory/contracts/feature-flags";
import type { HeldTransferOrder } from "@nd-factory/contracts/machine-endpoint";
import { type HeldProgress, type HeldTransfer, type HeldTransferProblem, type HeldTransferResult, SECRET_SCAN_TTL_SECONDS, SECRET_TRANSFER_DELIVER_SECONDS, type SecretTransferRow, secretTransferCodec, secretTransferKey } from "@nd-factory/contracts/rows/local";
import { type AppliedSecretEntry, type HeldEntryChange, type SettingChange, settingPlanCodec, settingPlanKey, type SettingPlanRow } from "@nd-factory/contracts/rows/local/setting-proposals";
import { type SettingRefusal, settingRefusalOf } from "@nd-factory/contracts/setting-refusals";
import type { Clock } from "@nd-factory/core/clock";
import { putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { supportsFeature } from "../machines/features.ts";
import { readMachine } from "../machines/rows.ts";
import { type Loaded, load } from "../projects/rows.ts";
import { groupToEnter, refOf } from "../secrets/account-group-choices.ts";
import type { HeldRegister } from "../secrets/index.ts";
import { readContainer } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { askConversationWrites, conversationOf } from "./queue-asks.ts";
import { readSessions } from "./rows.ts";
import { failedWith, markWrite, secretPhrase, withApplied } from "./setting-plan-rows.ts";
import { wakeMachines } from "./wake.ts";

// 預けた値を使うシークレットの登録（issues/3877/design.md の「値を出さずに登録の案へ渡す」）。本人の確定で転送の行を作り、その PC が送った値を、確定した本人として登録し、
// 結果を案の行と会話へ返す。値は、要求の本文と暗号化だけが扱い、行・ログ・会話・応答のどこにも出さない

/** 会話への結果の書き込みが、ほかの書き込みと並んで外れたときに読み直す回数 */
const RECORD_TRIES = 3;

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const transferKeyOf = (machineId: string, transferId: string) => secretTransferKey({ machine_id: machineId, transfer_id: transferId });

/** 預けた値の登録の進み。値を受けた後に結果を書けなかったものは、期限までは待ち、過ぎたら届かなかったものにする */
function progressOf({ held, deliver_by }: SecretTransferRow, nowMs: number): HeldProgress {
  const result = held?.result ?? null;
  if (result !== null) return { state: "refused", deliver_by, reason: result.reason };
  return { state: Date.parse(deliver_by) > nowMs ? "waiting" : "expired", deliver_by, reason: null };
}

async function readProgress(db: Db, machineId: string | undefined, transferId: string | undefined, nowMs: number): Promise<HeldProgress | null> {
  if (machineId === undefined || transferId === undefined) return null;
  const transfer = await load(db, secretTransferCodec, transferKeyOf(machineId, transferId), "local");
  return transfer === null ? null : progressOf(transfer.row, nowMs);
}

/** 案の変更に、預けた値の登録の進みを添えた、フロントへ返す形。登録できた変更には添えない */
export async function withHeldProgress(db: Db, { machine_id, changes }: Pick<SettingPlanRow, "machine_id" | "changes">, nowMs: number) {
  return await Promise.all(
    changes.map(async ({ transfer_id, ...entry }) => {
      const registration = entry.state === "open" ? await readProgress(db, machine_id, transfer_id, nowMs) : null;
      return registration === null ? entry : { ...entry, registration };
    }),
  );
}

/** 案の行の変更が、預けた値の登録なら、その中身。ID と大きさのどちらかが無ければ null */
function heldChangeOf(change: SettingChange | undefined): HeldEntryChange | null {
  if (change?.kind !== "secret_entry" || change.held === undefined || change.held_bytes === undefined) return null;
  const { held, held_bytes } = change;
  return { ...change, held, held_bytes };
}

/**
 * 預けた値の登録を確定する。ここでは何も登録せず、案を書いたセッションの PC が値を送れるよう、転送の行を作る。案の変更は、登録できるまで確定前のままにする。
 * 値はセッションのコンテナのメモリにあるので、コンテナが動いていなければ、もう無い
 */
export async function applyHeldEntry(deps: LocalDeps, ctx: HandlerContext, read: Loaded<SettingPlanRow>, index: number, given: AppliedSecretEntry): Promise<HandlerOutput> {
  const { machine_id, session_id, plan_id, user_id } = read.row;
  const planned = read.row.changes[index];
  const change = heldChangeOf(planned?.change);
  if (change === null || planned === undefined || machine_id === undefined || session_id === undefined) return failedWith("state_mismatch");
  const userId = user_id as Id<"usr">;
  const isOn = async (flag: "session_settings" | "account_groups") => (await deps.flags?.isOn(flag, userId)) === true;
  if (!(await isOn("session_settings")) || (given.account_group !== undefined && !(await isOn("account_groups")))) return refuse(FEATURE_DISABLED.status, FEATURE_DISABLED.code);
  const machine = await readMachine(ctx.db, userId, machine_id as Id<"mch">);
  if (machine === null) return failedWith("not_found");
  if (!supportsFeature(machine, "held_secrets")) return refuse(409, "runtime_outdated");
  if ((await readContainer(ctx.db, machine_id, session_id))?.state !== "running") return refuse(409, "held_value_missing");
  const nowMs = ctx.clock.epochMs();
  if ((await readProgress(ctx.db, machine_id, planned.transfer_id, nowMs))?.state === "waiting") return failedWith("state_mismatch");
  const isOwn = change.place.holder === "user";
  if (!isOwn && given.account_group !== undefined) return failedWith("not_found");
  const group = isOwn ? await groupToEnter(ctx, given.account_group) : null;
  if (group?.ok === false) return refuse(group.status, group.reason);

  const transfer_id = newId("stf", ctx.clock);
  const now = ctx.clock.iso();
  const row: Omit<SecretTransferRow, "incarnation" | "schema_version"> = {
    version: 1,
    machine_id,
    transfer_id,
    user_id,
    state: "confirmed",
    entries: [],
    held: { session_id, plan_id, index, change, replace: given.replace === true, account_group: group?.column ?? null, result: null },
    deliver_by: new Date(nowMs + SECRET_TRANSFER_DELIVER_SECONDS * 1000).toISOString(),
    delivered_at: null,
    created_at: now,
    updated_at: now,
    expire_at: Math.floor(nowMs / 1000) + SECRET_SCAN_TTL_SECONDS,
  };
  const next = { ...read.row, changes: read.row.changes.map((entry, i) => (i === index ? { ...entry, transfer_id } : entry)) };
  return {
    result: { ok: true, item: { plan_id, index, transfer_id } },
    writes: [putIfAbsent({ table: "local", item: rowToCreate(secretTransferCodec, row), onConflict: "fail" }), markWrite(read, next, ctx.clock)],
    afterCommit: async () => void (await wakeMachines(deps, ctx.db, userId, { type: "wake", machineId: machine_id })),
  };
}

/** PC へ渡す、預けた値の読み方 */
export const heldOrderOf = ({ transfer_id, held }: SecretTransferRow): HeldTransferOrder[] => (held === undefined ? [] : [{ transfer_id, session_id: held.session_id, held: held.change.held }]);

// 登録できなかった理由と、AI が次にすること。同じ案は、値が残っていれば、もう一度確定できる
const RETRY = "利用者に、同じカードでもう一度確定するよう伝えてください";
const PROBLEMS: Readonly<Record<HeldTransferProblem, SettingRefusal>> = {
  held_value_missing: settingRefusalOf("held_value_missing"),
  name_not_allowed: settingRefusalOf("name_not_allowed"),
  cloud_key_not_allowed: settingRefusalOf("cloud_key_not_allowed"),
  value_too_long: { reason: "値が、登録できる大きさの上限を超えています", next: "nd-settings hold で短い値を預け、案を出し直してください" },
  name_taken: { reason: "同じ名前のシークレットが、もう登録されています", next: "値を置き換えてよければ、同じカードでもう一度確定するよう利用者に伝えてください。別に登録するなら、別の名前で案を出し直してください" },
  not_found: { reason: "登録先が見つからないか、利用者が登録できません", next: "登録先を nd-settings show で読み直し、案を出し直してください" },
  unreadable: { reason: "PC が、預けた値を読めませんでした", next: RETRY },
  not_copyable: { reason: "預けた値を登録できませんでした", next: RETRY },
  conflict: { reason: "登録の間に、ほかで同じシークレットが変わりました", next: RETRY },
};

/** 会話の AI へ送る結果の文。値も用途も書かない */
function resultText({ name, tool, secret_kind: kind }: HeldEntryChange, { reason }: HeldTransferResult): string {
  const phrase = secretPhrase({ name, tool, kind });
  if (reason === null) return `${phrase}が、預けた値で登録されました。値はここに書きません。接続できるかは、まだ確かめていません。`;
  const problem = PROBLEMS[reason];
  return `${phrase}を、預けた値で登録できませんでした。${problem.reason}。次にすること: ${problem.next}。`;
}

type Sent = { readonly value: string } | { readonly problem: HeldTransferProblem } | undefined;

/** 届いた預けた値を、確定した本人として登録する。値が届かなければ、登録せずに理由を返す */
export async function registerHeld(db: Db, clock: Clock, userId: Id<"usr">, { change, replace, account_group }: HeldTransfer, sent: Sent, register: HeldRegister): Promise<HeldTransferResult> {
  if (sent === undefined || "problem" in sent) return { status: "refused", reason: sent?.problem ?? "unreadable", secret_id: null };
  return await register(db, clock, userId, { change, group: change.place.holder === "user" ? refOf(account_group ?? undefined) : undefined, replace, value: sent.value });
}

/** 結果を会話へ知らせ、案の行を進める書き込み。登録できなければ、案は確定前のまま残し、カードを読み直させる。案が置き換わったか消えていれば、会話への知らせだけにする */
async function resultWrites(db: Db, clock: Clock, { machine_id, user_id, transfer_id }: SecretTransferRow, held: HeldTransfer, result: HeldTransferResult): Promise<TransactItem[]> {
  const machineId = machine_id as Id<"mch">;
  const [container, plan] = await Promise.all([readContainer(db, machine_id, held.session_id), load(db, settingPlanCodec, settingPlanKey({ user_id, plan_id: held.plan_id }), "local")]);
  const conversation = container === null ? null : conversationOf(container, await readSessions(db, machineId), clock.epochMs());
  const told = conversation === null ? [] : askConversationWrites({ machineId, conversation, text: resultText(held.change, result), origin: "secret_entry", clock });
  const entry = plan?.row.changes[held.index];
  if (plan === null || entry?.transfer_id !== transfer_id) return told;
  return [...told, markWrite(plan, result.secret_id === null ? plan.row : withApplied(plan.row, held.index, { change: entry.change }), clock)];
}

/** 結果を、転送の行（recorded）・案の行・会話に、1 回のトランザクションで書く。ほかの確定と並んで外れたら、案を読み直す */
export async function recordHeld(db: Db, clock: Clock, row: SecretTransferRow, held: HeldTransfer, result: HeldTransferResult, recorded: TransactItem): Promise<boolean> {
  for (let tries = 0; tries < RECORD_TRIES; tries += 1) {
    if ((await writeAtomically(db, [recorded, ...(await resultWrites(db, clock, row, held, result))])).ok) return true;
  }
  return false;
}
