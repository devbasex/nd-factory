import { FEATURE_DISABLED } from "@nd-factory/contracts/feature-flags";
import { SECRET_CHECK_BATCH_MAX, type SecretCheckOrder, type SecretCheckResultRequest } from "@nd-factory/contracts/machine-endpoint";
import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { type MachineRow, SECRET_CHECK_REPLY_SECONDS, SECRET_CHECK_TTL_SECONDS, secretCheckCodec, secretCheckKey, type SecretCheckResult, type SecretCheckRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { secretCodec, secretKey } from "@nd-factory/contracts/rows/secrets";
import { toolIdOf } from "@nd-factory/contracts/secret-tools";
import { isSelf } from "@nd-factory/core/auth";
import type { Clock } from "@nd-factory/core/clock";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { supportsFeature } from "../machines/features.ts";
import { readMachine, readOwnerMachines } from "../machines/rows.ts";
import { load, loadAll, loadProject, type Loaded } from "../projects/rows.ts";
import { hiddenSecretIds } from "../secrets/account-group-choices.ts";
import { readSessionSecrets, winningSecrets } from "../secrets/delivery.ts";
import { seatOf } from "../teams/seats-of.ts";
import { readContainers } from "./consultations.ts";
import { ownerAsks } from "./owner-asks.ts";
import { readContainer } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { type AskAudit, askConversationWrites, conversationOf } from "./queue-asks.ts";
import { isExpired, readSessions } from "./rows.ts";
import { stillSeated } from "./session-givable.ts";
import { givenSecrets, secretsAfterChange, wantsSecrets } from "./session-secrets.ts";
import { failedWith, secretPhrase } from "./setting-plan-rows.ts";
import { wakeMachines } from "./wake.ts";

// シークレットの接続の確認の依頼と結果（#2186。docs/nd-factory/mission-scenario-checks.md の「接続の確認」）。値はここを通らない。
// 依頼は利用者ごとの行に置き、値を置けた本人のセッションのある PC の nd ランタイムへ、1 回だけ渡す

type CreateItem = ItemOf<Extract<(typeof OPERATIONS)[number], { name: "secret_checks.create" }>>;
type Owner = Pick<MachineRow, "machine_id" | "user_id">;
type NewCheck = Omit<SecretCheckRow, "incarnation" | "schema_version">;

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });

const readChecks = async (db: Db, userId: string, nowMs: number): Promise<Loaded<SecretCheckRow>[]> =>
  (await loadAll<SecretCheckRow>(db, secretCheckCodec, `USER#${userId}`, "SECRET_CHECK#", "local")).filter(({ row }) => !isExpired(row.expire_at, nowMs));

/** 渡した後、結果を受ける期限の内か */
const isAwaited = ({ state, handed }: Pick<SecretCheckRow, "state" | "handed">, nowMs: number): boolean => state === "handed" && handed !== undefined && Date.parse(handed.at) + SECRET_CHECK_REPLY_SECONDS * 1000 > nowMs;

function checkView(row: NewCheck, nowMs: number) {
  const { check_id, project_id, secret_id, name, state, handed, result, created_at, updated_at } = row;
  return {
    check_id,
    project_id,
    secret_id,
    name,
    state: state === "handed" && !isAwaited(row, nowMs) ? ("expired" as const) : state,
    session: handed === undefined ? null : { machine_id: handed.machine_id, session_id: handed.session_id },
    result: result ?? null,
    created_at,
    updated_at,
  };
}

/** 確認を打つ相手になりうるセッションか。動いていて、そのプロジェクトのもので、そのシークレットを渡すと決めたもの。ミッションと相談のセッションでは打たない */
const canRunCheck = (session: SessionContainerRow, { project_id, secret_id }: Pick<SecretCheckRow, "project_id" | "secret_id">): boolean =>
  session.state === "running" && session.consultation === undefined && session.project_id === project_id && session.secret_ids?.includes(secret_id) === true;

const listHandler: Handler = async (_raw, ctx) => {
  if (!isSelf(ctx.principal)) return failedWith("not_found");
  const nowMs = ctx.clock.epochMs();
  const [checks, hidden] = await Promise.all([readChecks(ctx.db, ctx.principal.userId, nowMs), hiddenSecretIds(ctx)]);
  const rows = checks.flatMap(({ row }) => (hidden.has(row.secret_id) ? [] : [row])).sort((a, b) => (a.check_id < b.check_id ? 1 : -1));
  return { result: { ok: true, items: rows.map((row) => checkView(row, nowMs)), next_cursor: null }, writes: [] };
};

/** 確認を打てる PC があるか。打つ相手のセッションがもう動いていれば、その PC だけを見る（動いていなければ、どの PC で始めてもよい） */
async function hasCapableMachine(db: Db, userId: Id<"usr">, target: Pick<SecretCheckRow, "project_id" | "secret_id">): Promise<boolean> {
  const machines = await readOwnerMachines(db, userId);
  const isRunning = await Promise.all(machines.map(async ({ machine_id }) => (await readContainers(db, machine_id)).some((session) => canRunCheck(session, target))));
  const running = machines.filter((_machine, index) => isRunning[index]);
  return (running.length > 0 ? running : machines).some((machine) => supportsFeature(machine, "secret_check"));
}

/** 結果を知らせる先が、本人の PC のセッションか */
async function isOwnSession(db: Db, userId: Id<"usr">, { machine_id, session_id }: NonNullable<CreateItem["notify"]>): Promise<boolean> {
  const machine = await readMachine(db, userId, machine_id as Id<"mch">);
  return machine !== null && machine.state !== "deleted" && (await readContainer(db, machine_id, session_id)) !== null;
}

const createHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const { project_id, secret_id, notify } = raw as CreateItem;
    if (!isSelf(ctx.principal)) return failedWith("not_found");
    const { userId } = ctx.principal;
    if ((await deps.flags?.isOn("mission_scenarios", userId)) !== true) return refuse(FEATURE_DISABLED.status, FEATURE_DISABLED.code);
    // 見えないプロジェクトとシークレットは、有るか無いかを知らせない（I2）
    const teamId = (await loadProject(ctx.db, project_id))?.row.current_team_id;
    if (teamId === undefined || (await seatOf(ctx.db, teamId as Id<"team">, userId)) === null) return failedWith("not_found");
    if ((await hiddenSecretIds(ctx)).has(secret_id)) return failedWith("not_found");
    // 始めるセッションは決まっていないので、そのシークレットと同じアカウントグループのセッションに渡るかで見る
    const group = (await load(ctx.db, secretCodec, secretKey({ holder_id: userId, secret_id }), "secrets"))?.row.account_group;
    const secrets = await readSessionSecrets(ctx.db, { userId, projectId: project_id, teamId, accountGroup: group === "any" ? "none" : group });
    const secret = secrets.find(({ row }) => row.secret_id === secret_id)?.row;
    if (secret === undefined || (notify !== undefined && !(await isOwnSession(ctx.db, userId, notify)))) return failedWith("not_found");
    const tool = toolIdOf(secret);
    // 同じ名前のほかの置き場が勝つものは、セッションへ渡らない
    if (!secret.has_value || tool === null || !winningSecrets(secrets).some(({ row }) => row.secret_id === secret_id)) return failedWith("state_mismatch");
    if (!(await hasCapableMachine(ctx.db, userId, { project_id, secret_id }))) return refuse(409, "runtime_outdated");

    const nowMs = ctx.clock.epochMs();
    const now = ctx.clock.iso();
    const row: NewCheck = {
      version: 1,
      user_id: userId,
      check_id: newId("sck", ctx.clock),
      project_id,
      secret_id,
      name: secret.name,
      kind: secret.kind,
      tool,
      ...(notify === undefined ? {} : { notify }),
      state: "requested",
      created_at: now,
      updated_at: now,
      expire_at: Math.floor(nowMs / 1000) + SECRET_CHECK_TTL_SECONDS,
    };
    // 待っている間に何度押しても、セッションが始まったときに打つのは 1 回にする
    const replaced = (await readChecks(ctx.db, userId, nowMs)).filter(({ row: old }) => old.state === "requested" && old.secret_id === secret_id && old.project_id === project_id);
    return {
      result: { ok: true, item: checkView(row, nowMs) },
      writes: [
        { ...putIfAbsent({ table: "local", item: rowToCreate(secretCheckCodec, row), onConflict: "fail" }), marks: await ownerAsks(ctx.db, userId) },
        ...replaced.map(({ row: old, stored }) => deleteIfVersion({ table: "local", key: secretCheckKey(old), expect: stored, onConflict: "rebuild" })),
      ],
      afterCommit: async () => void (await wakeMachines(deps, ctx.db, userId)),
    };
  };

export const secretCheckHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "secret_checks.list": listHandler,
  "secret_checks.create": createHandler(deps),
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

/** 今の値を置き終えていて、今も渡してよいセッションか。値を入れ替えた直後は、新しい値が届くまで待つ */
async function isReady(db: Db, machine: MachineRow, session: SessionContainerRow, secretId: string): Promise<boolean> {
  if (session.secrets_placed?.secret_ids.some((id) => id === secretId) !== true || wantsSecrets(session)) return false;
  if (!(await stillSeated(db, machine, session)).ok || (await secretsAfterChange(db, machine.user_id, session)) !== null) return false;
  return (await givenSecrets(db, machine, session)).some(({ row }) => row.secret_id === secretId);
}

type ReadyCheck = { readonly check: Loaded<SecretCheckRow>; readonly session: SessionContainerRow };

/** この PC のセッションで今打てる、まだ渡していない依頼。古い順。トグルが Off の間は、前に受けた依頼も渡さない */
async function readyChecks(deps: LocalDeps, db: Db, machine: MachineRow, nowMs: number): Promise<ReadyCheck[]> {
  if ((await deps.flags?.isOn("mission_scenarios", machine.user_id as Id<"usr">)) !== true) return [];
  const waiting = (await readChecks(db, machine.user_id, nowMs)).filter(({ row }) => row.state === "requested").sort((a, b) => (a.row.check_id < b.row.check_id ? -1 : 1));
  if (waiting.length === 0) return [];
  const sessions = await readContainers(db, machine.machine_id);
  const ready = await Promise.all(
    waiting.map(async (check) => {
      for (const session of sessions) if (canRunCheck(session, check.row) && (await isReady(db, machine, session, check.row.secret_id))) return [{ check, session }];
      return [];
    }),
  );
  return ready.flat();
}

/** この PC で今打てる依頼があるか */
export const hasSecretChecks = async (deps: LocalDeps, db: Db, machine: MachineRow, nowMs: number): Promise<boolean> => (await readyChecks(deps, db, machine, nowMs)).length > 0;

/** マシンへ渡す依頼と、渡した印の書き込み。印が外れたら（ほかの PC が先に受けた）、要求の全体が書かれず、マシンが読み直す */
export async function secretChecksList(deps: LocalDeps, db: Db, machine: MachineRow, clock: Clock): Promise<{ readonly checks: SecretCheckOrder[]; readonly writes: TransactItem[] }> {
  const ready = (await readyChecks(deps, db, machine, clock.epochMs())).slice(0, SECRET_CHECK_BATCH_MAX);
  const now = clock.iso();
  return {
    checks: ready.map(({ check: { row }, session }) => ({ check_id: row.check_id, session_id: session.session_id, generation: session.generation, tool: row.tool, name: row.name })),
    writes: ready.map(({ check, session }) =>
      replaceRead({ table: "local", codec: secretCheckCodec, read: check, next: { ...check.row, state: "handed", handed: { machine_id: machine.machine_id, session_id: session.session_id, at: now }, updated_at: now }, onConflict: "fail" }),
    ),
  };
}

const RESULT_WORDS: Readonly<Record<SecretCheckResult, string>> = {
  connected: "接続できた",
  wrong_value: "値が違う",
  expired: "期限切れか取り消し",
  forbidden: "権限不足",
  login_required: "ログインが必要",
  unreachable: "届かない",
  busy: "混んでいる",
  unverified: "未確認",
};

/** 会話の AI へ送る結果の文。書くのは名前・種類・結果の種類だけ */
const resultText = ({ name, tool, kind }: SecretCheckRow, result: SecretCheckResult): string =>
  `${secretPhrase({ name, tool, kind })}の接続の確認の結果は「${RESULT_WORDS[result]}」です。値と相手の応答はここに書きません。`;

/** 結果を受けたか。toldMachine は、会話へ知らせた PC（知らせなければ null） */
export type SecretCheckOutcome = { readonly result: "recorded" | "closed"; readonly toldMachine: string | null; readonly writes: readonly TransactItem[] };

/** 結果を行に残し、同じ書き込みで、依頼が指した会話へ知らせる。受けるのは、渡したマシンから、期限の内の 1 回だけ */
export async function secretCheckUpdate(db: Db, machine: Owner, { check_id, result }: SecretCheckResultRequest, clock: Clock, audit: AskAudit): Promise<SecretCheckOutcome> {
  const nowMs = clock.epochMs();
  const read = await load<SecretCheckRow>(db, secretCheckCodec, secretCheckKey({ user_id: machine.user_id, check_id }), "local");
  if (read === null || !isAwaited(read.row, nowMs) || read.row.handed?.machine_id !== machine.machine_id) return { result: "closed", toldMachine: null, writes: [] };
  const recorded = replaceRead({ table: "local", codec: secretCheckCodec, read, next: { ...read.row, state: "done", result, updated_at: clock.iso() }, onConflict: "fail" });
  const { notify } = read.row;
  const container = notify === undefined ? null : await readContainer(db, notify.machine_id, notify.session_id);
  const machineId = notify?.machine_id as Id<"mch">;
  const conversation = container === null ? null : conversationOf(container, await readSessions(db, machineId), nowMs);
  if (conversation === null) return { result: "recorded", toldMachine: null, writes: [recorded] };
  return { result: "recorded", toldMachine: machineId, writes: [recorded, ...askConversationWrites({ machineId, conversation, text: resultText(read.row, result), origin: "secret_entry", clock, audit })] };
}
