import { FEATURE_FLAG_NAMES, type FeatureFlagName } from "@nd-factory/contracts/feature-flags";
import type { OperationDef } from "@nd-factory/contracts/operation";
import { OPERATIONS, UNSERVED_OPERATIONS, type OperationName } from "@nd-factory/contracts/operations";
import type { AuditRow } from "@nd-factory/contracts/rows/audit";
import { FLAGS_PK, globalFlagCodec, USAGE_PK, usageDayCodec, usageDayExpireAt, userFlagCodec, type FeatureUsageReport, type UsageCount, type UsageDayRow, type UsageStatus } from "@nd-factory/contracts/rows/saas";
import type { Clock } from "@nd-factory/core/clock";
import { putIfAbsent, rowToCreate, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, RowKey, StoredRow } from "@nd-factory/core/db";
import { decideFlag } from "@nd-factory/core/feature-flags";
import type { Logger } from "@nd-factory/core/log";
import { parsed as auditOf, userOf } from "../audit/rows.ts";
import { loadAll, parsed } from "../projects/rows.ts";
import { readOwners } from "./owners.ts";

// 機能の使われ方（docs/nd-factory/feature-usage.md）。操作の記録（db-audit）から、操作とフィーチャートグルごとの使われた回数と使った人の数を日ごとに数え、
// db-saas に 1 日 1 行で置く。読むのは SaaS オーナーとその委任だけ。利用者・チーム・プロジェクトの ID は行にも応答にもログにも出さない

// トグルの機能を使ったことになる操作。ほかの操作の中で使った分は、その記録の行に残した名前（列 feature）で足す。recorded は、使っても専用の操作が呼ばれないので、その名前だけで数えるもの。
// unmeasured は、端末の中だけで済んで API に何も届かないもの。数えられないので、使われ方を判定しない。
// ひとりでに呼ばれる操作（停止のたびのコピーの作成・押さずにつなぎ直す browser_connections.open など）は、使ったことにならないので書かない
const FLAG_OPERATIONS: Readonly<Record<FeatureFlagName, readonly OperationName[] | "recorded" | "unmeasured">> = {
  "notice.web_push": "recorded",
  "notice.slack": "recorded",
  onboarding: "recorded",
  mission_scenarios: "recorded",
  local_browser: ["local_browsers.create", "machine.browser_connections.create"],
  // 移す先の PC がコピーを受け取り終えた
  session_move: ["machine.session_carries.settle"],
  context_extension: ["session_context_extensions.answer"],
  element_pick: "recorded",
  // このトグルが絞るのは証明の発行そのもの
  mission_token: ["machine.mission_tokens.create"],
  connectors: ["machine.connector_proofs.create"],
  "connectors.notion": "recorded",
  "connectors.figma": "recorded",
  "connectors.custom": "recorded",
  "connectors.hubspot": "recorded",
  "connectors.google_workspace": "recorded",
  // 一覧の受け取りと読み取りは、ひとりでに呼ばれる。使ったことになるのは「テスト開始」と「このテストは要らない」
  acceptance_tests: ["acceptance_tests.start"],
  message_history: "unmeasured",
  terminal_panel: ["session_terminals.open"],
  local_environment: ["local_envs.open"],
  "local_environment.serve": ["local_envs.serve"],
  // 開く操作はフロントがひとりでにくり返すので、使った数にならない
  status_panel: "unmeasured",
  machine_detach: ["machine_detaches.create"],
  session_pause: ["session_containers.pause"],
  plugins: ["plugins.create"],
  problem_report: "recorded",
  // カードは会話ログを読んで出すだけで、API に何も届かない。別の道を選ぶのは検査が止めたときだけで、その数は使われ方を表さない
  "guide.safety_check": "unmeasured",
  // 選ぶ操作は、ほかの設定の保存と同じ users.update
  "guide.beginner_mode": "recorded",
  // PC の中だけで済み、API に何も届かない
  self_diagnosis: "unmeasured",
  stopped_session_reading: "unmeasured",
  // 一覧の読み直し方が変わるだけで、人の操作が無い
  change_marks: "unmeasured",
  // 定期にひとりでに照らすだけで、人の操作が無い
  front_check: "unmeasured",
  // 使うのは、ほかの会話の文と同じ local_inputs.create。専用の操作が無い
  pc_diagnosis_guide: "unmeasured",
  account_groups: ["account_groups.create"],
  mfa: ["mfa_methods.create"],
  mfa_phone: ["mfa_phone_requests.create"],
  // 会話のカードから渡した分は setting_plans.apply の記録になるので、そこに残した名前で足す
  secret_shares: ["secret_shares.create"],
  // 選んだことは端末だけが覚え、始める操作はほかの道と同じなので、API では見分けられない
  first_guide: "unmeasured",
  // 読む口は、ミッションのセッションの読み取りと案の受け取りと同じ操作を使うので、どちらの分かを見分けられない
  session_settings: "unmeasured",
  // 移行を進めるコマンドはコンテナの中で動く。渡してよい印を付ける操作は、オンボーディングの「作り始める」も使うので、どちらの分かを見分けられない
  development_start: "unmeasured",
  cloud_setup: ["cloud_setups.create"],
};

// 使われ方が少なくて当たり前なので判定しない操作。後始末の動詞と、初めの設定・メンバーと権限・運営の対象の操作。新しく足した操作は、ここに当たらなければ判定される
const SELDOM_VERBS: ReadonlySet<string> = new Set(["delete", "remove", "revoke", "withdraw", "cancel", "dismiss", "leave", "archive", "close"]);
const SELDOM_ENTITIES: ReadonlySet<string> = new Set([
  "sessions", "users", "logins", "login_links", "mfa_methods", "mfa_challenges", "mfa_recovery_codes", "mfa_confirmations", "mfa_recoveries", "mfa_phone_requests", "mfa_phone_answers", "allowed_domains", "local_browsers", "first_guides",
  "teams", "seats", "connector_apps", "connector_companies", "connector_limits", "invitations", "projects", "project_transfers", "delegations",
  "github_installations", "repositories", "work_repositories", "shared_document_places", "cloud_federations", "cloud_setups", "settings_backups", "notification_targets",
  "machines", "machine_teams", "machine_concurrency", "machine_runtime", "machine_auto_update", "machine_session_carry", "machine_stops", "machine_starts", "machine_storage_alerts", "machine_registrations",
  "ndf_auths", "ndf_auth_logins", "spend_caps", "saas_flags", "saas_owners", "saas_developer_modes",
]);

const ALL: readonly OperationDef[] = OPERATIONS;
const UNSERVED: ReadonlySet<string> = new Set(UNSERVED_OPERATIONS);
// トグルの判定に使う操作。どれも定期の通信の印を付けない（付けると、数える元の記録が残らなくなる）
export const BY_FLAG: ReadonlySet<string> = new Set(Object.values(FLAG_OPERATIONS).flatMap((counted) => (typeof counted === "string" ? [] : counted)));
// 数えない操作の対象。理解の記録は、答えた回数を本人のほかの人に件数でも見せない（docs/nd-factory/beginner-mode.md の「理解をどう見るか」）
const UNCOUNTED_ENTITIES: ReadonlySet<string> = new Set(["understandings"]);
// 変える操作のうち、フロントがひとりでに送り、使ったかを表さないので数えないもの
const UNCOUNTED_OPERATIONS: ReadonlySet<string> = new Set<OperationName>(["local_browsers.report"]);
// 日ごとに数え、一覧に出す操作。利用者が呼び、受けるコードがある変える操作。読む操作は、ほとんどが自動の読み直しで、使ったかを表さないので外す。
// 一覧もここから作るので、前の版が数えた日の行に残る読む操作の数は出ない
const COUNTED: readonly OperationDef[] = ALL.filter((op) => op.endpoint === "user" && op.access === "write" && !UNSERVED.has(op.name) && !UNCOUNTED_ENTITIES.has(op.entity) && !UNCOUNTED_OPERATIONS.has(op.name));
// 判定する操作。トグルの機能の操作は、トグルで判定する
const JUDGED: ReadonlySet<string> = new Set(COUNTED.filter((op) => !SELDOM_VERBS.has(op.verb) && !SELDOM_ENTITIES.has(op.entity) && !BY_FLAG.has(op.name)).map((op) => op.name));

// 判定に使う日数。どの日の行にも居る機能だけを「出してから 14 日たった」とみなす
export const JUDGED_DAYS = 14;
// 判定に使う日の合計がこれより少なければ、使われ方が少ない。14 日の平日は 10 日なので、平日に 1 日 1 回に届かないもの
export const LOW_BELOW = 10;
// 読み出しが返す日数
const SHOWN_DAYS = 28;
// 数え残しを埋めに戻る日数。関数が 1〜2 日失敗しても抜けない
const CATCH_UP_DAYS = 3;
const SCAN_PAGE = 1_000;
const DAY_MS = 86_400_000;

// 使ったことになる記録の、使った人。1 回の要求に 1 行ある要約の行のうち、成功したものだけを数える（要素の行を足すと二重になる）。
// 利用者の操作は、人と、その人の委任と AI の要求を数え、サーバーがマシンの要求の中で書いた行は数えない。マシンの操作は、マシンの持ち主
function personWhoUsed(row: AuditRow): string | null {
  // マシンの操作は、断っても outcome が ok のまま理由だけを残す
  if (row.item_index !== undefined || row.result.outcome !== "ok" || row.result.reasons.length > 0) return null;
  return row.operation.startsWith("machine.") ? (row.actor.user_id ?? null) : userOf(row);
}

// 機能の名前を残した記録の、使った人。名前は、成功した要素の行か、要素を持たない要求の行の 1 行だけが持つ
function personWhoUsedFeature({ actor, result }: AuditRow): string | null {
  return result.outcome === "ok" && result.reasons.length === 0 ? (actor.user_id ?? null) : null;
}

type Tally = { uses: number; readonly people: Set<string> };

/** 1 日の記録を操作ごとに数え、トグルごとの数を組む。使われなかったものは 0 で返す */
function createUsageCounter() {
  const byOperation = new Map<string, Tally>();
  const byFeature = new Map<string, Tally>();
  const tally = (tallies: Map<string, Tally>, name: string, person: string | null): void => {
    if (person === null) return;
    const found = tallies.get(name) ?? { uses: 0, people: new Set<string>() };
    found.uses += 1;
    found.people.add(person);
    tallies.set(name, found);
  };
  const countOf = (name: string, tallies: readonly (Tally | undefined)[]): UsageCount => {
    const found = tallies.filter((t) => t !== undefined);
    // 同じ人が 2 つの操作を使っても 1 人
    return { name, uses: found.reduce((sum, t) => sum + t.uses, 0), people: new Set(found.flatMap((t) => [...t.people])).size };
  };
  return {
    add(row: AuditRow): void {
      tally(byOperation, row.operation, personWhoUsed(row));
      if (row.feature !== undefined) tally(byFeature, row.feature, personWhoUsedFeature(row));
    },
    result: (flagsOn: readonly FeatureFlagName[]): Pick<UsageDayRow, "operations" | "flags"> => ({
      operations: COUNTED.map(({ name }) => countOf(name, [byOperation.get(name)])),
      flags: flagsOn.map((name) => {
        const counted = FLAG_OPERATIONS[name];
        const operations = typeof counted === "string" ? [] : counted;
        return countOf(name, [byFeature.get(name), ...operations.map((operation) => byOperation.get(operation))]);
      }),
    }),
  };
}

/** 日ごとの数（新しい順）から、機能 1 つの使われ方を決める。1 日でも行に居なければ、出てから日数がたっていない（途中で Off にした・数えた日が足りないときも同じ） */
export function judgeUsage(days: readonly (UsageCount | undefined)[], judged: boolean): { readonly status: UsageStatus; readonly uses: number } {
  const recent = days.slice(0, JUDGED_DAYS);
  const uses = recent.reduce((sum, count) => sum + (count?.uses ?? 0), 0);
  if (!judged) return { status: "not_judged", uses };
  if (recent.length < JUDGED_DAYS || recent.includes(undefined)) return { status: "recent", uses };
  return { status: uses < LOW_BELOW ? "low" : "used", uses };
}

// 今、環境の全体か、だれか 1 人にでも On のトグル
async function flagsOnForAnyone(db: Db): Promise<readonly FeatureFlagName[]> {
  const [globals, users] = await Promise.all([loadAll(db, globalFlagCodec, FLAGS_PK, "GLOBAL#", "saas"), loadAll(db, userFlagCodec, FLAGS_PK, "USER#", "saas")]);
  const global = new Map(globals.map(({ row }) => [row.name, row.on]));
  return FEATURE_FLAG_NAMES.filter((name) => decideFlag(name, { global }) || users.some(({ row }) => row.name === name && row.on));
}

// 操作の記録の区切り。人とマシンの要約の行は、利用者の区切りかプロジェクトの区切りにある（packages/contracts/src/rows/audit.ts の auditPartition）。
// 記録の表は期限までのすべての日の分を持つので走査せず、区切りの鍵の元になる利用者とプロジェクトの行を走査で集める
async function auditPartitions(db: Db): Promise<readonly string[]> {
  const found: string[] = [];
  for (const [table, sk] of [["users", "USER"], ["projects", "PROJECT"]] as const) {
    let startKey: RowKey | null = null;
    do {
      const page: Awaited<ReturnType<Db["scan"]>> = await db.scan(table, { limit: SCAN_PAGE, startKey, consistent: false });
      for (const row of page.items) if (row["sk"] === sk) found.push(String(row["pk"]));
      startKey = page.lastKey;
    } while (startKey !== null);
  }
  return found;
}

async function countDay(db: Db, partitions: readonly string[], day: string): Promise<ReturnType<typeof createUsageCounter>> {
  const counter = createUsageCounter();
  for (const pk of partitions) {
    let startKey: StoredRow | null = null;
    do {
      const page: Awaited<ReturnType<Db["query"]>> = await db.query("audit", { partition: { column: "pk", value: pk }, sort: { column: "sk", op: "begins_with", value: `${day}T` } }, { consistent: false, startKey });
      for (const raw of page.items) counter.add(auditOf(raw));
      startKey = page.lastKey;
    } while (startKey !== null);
  }
  return counter;
}

/** 終わった日のうち、まだ数えていない日を数えて 1 日 1 行で置く。数えた日は読み直さない */
export async function countFeatureUsage({ db, clock, log }: { readonly db: Db; readonly clock: Clock; readonly log: Logger }): Promise<void> {
  const ended = Array.from({ length: CATCH_UP_DAYS }, (_, i) => new Date(clock.epochMs() - (i + 1) * DAY_MS).toISOString().slice(0, 10));
  const counted = new Set((await readUsageDays(db, CATCH_UP_DAYS)).map((row) => row.day));
  const missing = ended.filter((day) => !counted.has(day));
  if (missing.length === 0) return;
  const [partitions, flagsOn] = await Promise.all([auditPartitions(db), flagsOnForAnyone(db)]);
  for (const day of missing) {
    const counter = await countDay(db, partitions, day);
    const countedAt = clock.iso();
    const item = rowToCreate(usageDayCodec, { day, ...counter.result(flagsOn), counted_at: countedAt, expire_at: usageDayExpireAt({ counted_at: countedAt }) });
    // 並んだ回が先に書いていれば、そのままにする
    const { ok } = await writeAtomically(db, [putIfAbsent({ table: "saas", item, onConflict: "fail" })]);
    log.info("feature_usage_counted", { day, written: ok });
  }
}

async function readUsageDays(db: Db, limit: number): Promise<readonly UsageDayRow[]> {
  const page = await db.query("saas", { partition: { column: "pk", value: USAGE_PK } }, { consistent: false, descending: true, limit });
  return page.items.map((raw) => parsed(usageDayCodec, raw).row);
}

/** saas_feature_usage.get。今あるトグルと数える操作を 1 件ずつ、判定と日ごとの数で返す */
export async function readFeatureUsage(db: Db): Promise<FeatureUsageReport> {
  const rows = await readUsageDays(db, SHOWN_DAYS);
  const usageOf = (kind: "flag" | "operation", name: string, judged: boolean) => {
    const counts = rows.map((row) => (kind === "flag" ? row.flags : row.operations).find((count) => count.name === name));
    const days = rows.flatMap(({ day }, i) => {
      const count = counts[i];
      return count === undefined || count.uses === 0 ? [] : [{ day, uses: count.uses, people: count.people }];
    });
    return { kind, name, ...judgeUsage(counts, judged), days };
  };
  const flags = FEATURE_FLAG_NAMES.map((name) => usageOf("flag", name, FLAG_OPERATIONS[name] !== "unmeasured"));
  const operations = COUNTED.map(({ name }) => usageOf("operation", name, JUDGED.has(name)));
  return { counted_days: rows.map((row) => row.day), judged_days: JUDGED_DAYS, low_below: LOW_BELOW, features: rows.length === 0 ? [] : [...flags, ...operations] };
}

/**
 * マシンの持ち主が SaaS オーナーなら、機能の使われ方。違えば null。
 * マシンの API の関数は db-saas に Query しか許されていないので（infra/lib/app-stack.ts の grantFlagReads）、SaaS オーナーの行も 1 行の取得でなく区切りの Query で見る
 */
export async function featureUsageForOwner(db: Db, userId: string): Promise<FeatureUsageReport | null> {
  return (await readOwners(db)).some(({ row }) => row.user_id === userId) ? await readFeatureUsage(db) : null;
}
