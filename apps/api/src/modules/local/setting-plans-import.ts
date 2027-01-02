import { type Capacity, capacityFor } from "@nd-factory/contracts/capacity";
import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { type ImportSettingChange, importSettingChange, SETTING_PLAN_CHANGES_MAX, type SettingPlanChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { destinationsOf, receivingOf } from "../notices/deliver.ts";
import { planningContextOf } from "../operate.ts";
import { personOf, workProjectOf } from "../projects/rows.ts";
import { type Difference, sameGithubRepository, type SettingsBackupResult } from "../projects/settings-backup-diff.ts";
import { readingBackup } from "../projects/settings-backup-get.ts";
import type { LocalDeps } from "./index.ts";
import { newProjectRefusal, operateOf, planWrites, prepare } from "./setting-plans.ts";
import { NO_NAMES } from "./setting-plan-calls.ts";
import { failedWith } from "./setting-plan-rows.ts";

// setting_plans.import。控えとの差分から本人が選んだ項目を、どのセッションにも結ばない取り込みの案にする（docs/nd-factory/detail/settings-backup.md の
// 「差分から案を作る」）。受けるのは項目を指す値だけで、案の中身は控えを読み直して検査したものから作る。確定は setting_plans.apply が持つ。
// 案に入れない理由に、控えの値は含めない

type Asked = ItemOf<Extract<(typeof OPERATIONS)[number], { name: "setting_plans.import" }>>;
type Ref = Asked["items"][number];
type Kind = ImportSettingChange["kind"];
/** 案に入れない理由。案の上限を超えたときは、今の値・上限・減らし方も持つ */
type Reason = { readonly reason: string; readonly capacity?: Capacity };
type Refused = Ref & { readonly change: Kind | null } & Reason;
/** 案に入れない理由のうち、控えとの差分が返す理由と、確定で呼ぶ操作の理由のほかのもの */
type SettingImportRefusal = "nothing_to_change" | "current_withheld" | "not_importable" | "team_to_confirm" | "destination_missing" | "project_not_created" | "too_many_changes";
/** 差分 1 件から作る変更と、変更にできない理由 */
type Drafted = { readonly changes: readonly ImportSettingChange[]; readonly reasons: readonly SettingImportRefusal[] };
type Draft = { readonly refs: readonly Ref[]; readonly change: ImportSettingChange };
type DifferenceOf<F extends Difference["file"]> = Extract<Difference, { file: F }>;
type Destinations = Awaited<ReturnType<typeof destinationsOf>>;

const only = (change: ImportSettingChange): Drafted => ({ changes: [change], reasons: [] });
const none = (reason: SettingImportRefusal): Drafted => ({ changes: [], reasons: [reason] });

function accountDraft({ backup }: DifferenceOf<"account">, destinations: Destinations): Drafted {
  switch (backup.key) {
    case "language":
      // 控えは言語の名前をどれも受けるが、選べる表示の言語は 2 つだけ
      return backup.value === "ja" || backup.value === "en" ? only({ kind: "account", locale: backup.value }) : none("not_importable");
    case "conversation_language":
      return only({ kind: "account", conversation_language: backup.value });
    case "time_zone":
      return only({ kind: "account", time_zone: backup.value });
    case "color_theme":
      return only({ kind: "account", color_theme: backup.value });
    case "notification": {
      // 控えは宛先を持たないので、同じ種類の登録済みの通知先ごとに 1 つの変更にし、どれに当てるかは本人が確定で選ぶ
      const targets = destinations.filter(({ row }) => row.kind === backup.kind);
      return targets.length === 0 ? none("destination_missing") : { changes: targets.map(({ row }) => ({ kind: "notification_target", destination_id: row.destination_id, ...receivingOf(backup) })), reasons: [] };
    }
  }
}

function teamDraft({ current, backup }: DifferenceOf<"teams">): Drafted {
  if (current === null) return only({ kind: backup.solo === true ? "solo_team_create" : "team_create", name: backup.name });
  return {
    changes: current.name === backup.name ? [] : [{ kind: "team_rename", team_id: current.team_id, name: backup.name }],
    // 1 人だけのチームの印は、作った後に変えられない
    reasons: current.solo === backup.solo ? [] : ["not_importable"],
  };
}

function projectDraft({ current, backup, team_to_confirm }: DifferenceOf<"projects">): Drafted {
  const [primary, ...others] = backup.repositories.filter((repository) => repository.primary);
  const subs = backup.repositories.filter((repository) => !repository.primary).map(({ github_repo }) => github_repo);
  if (current === null) {
    if (primary === undefined || others.length > 0) return none("not_importable");
    // チームは入れない。本人が確定で選ぶ（P2）。共有文書の置き場は、プロジェクトができてから決められる
    return {
      changes: [{ kind: "project_create", name: backup.name, primary_repository: primary.github_repo, ...(subs.length === 0 ? {} : { sub_repositories: subs }) }],
      reasons: backup.shared_documents === undefined ? [] : ["project_not_created"],
    };
  }
  const { project_id } = current;
  const found = backup.repositories.map((repository) => ({ repository, now: current.repositories.find((one) => sameGithubRepository(one, repository)) }));
  // メインのリポジトリは、作った後に変えられない
  const isPrimaryChanged = found.some(({ repository, now }) => (now?.primary ?? false) !== repository.primary);
  const place = backup.shared_documents;
  return {
    changes: [
      ...(current.name === backup.name ? [] : [{ kind: "project_rename" as const, project_id, name: backup.name }]),
      ...found.flatMap(({ repository, now }) => (now === undefined && !repository.primary ? [{ kind: "repository_add" as const, project_id, github_repo: repository.github_repo }] : [])),
      ...(place === undefined || place.toLowerCase() === current.shared_documents?.toLowerCase() ? [] : [{ kind: "shared_document_place" as const, project_id, github_repo: place }]),
    ],
    reasons: [...(isPrimaryChanged ? ["not_importable" as const] : []), ...(team_to_confirm === null ? [] : ["team_to_confirm" as const])],
  };
}

function draftOf(difference: Difference, destinations: Destinations): Drafted {
  // 今の値は案の「変える前の値」として読み出しに出るので、応答に出せない値を持つ設定は案にしない
  if (difference.file !== "account" && difference.current_withheld) return none("current_withheld");
  switch (difference.file) {
    case "ndf_user":
      return only({ kind: "ndf_user_setting", key: difference.key, value: difference.backup });
    case "account":
      return accountDraft(difference, destinations);
    case "teams":
      return teamDraft(difference);
    case "projects":
      return projectDraft(difference);
  }
}

/** アカウントの設定を 1 つの変更にまとめる。対話の言語は選ぶまで表示の言語に従うので、分けると、先の確定で後の「変える前の値」が変わる */
function withOneAccountChange(drafts: readonly Draft[]): Draft[] {
  const accounts = drafts.filter(({ change }) => change.kind === "account");
  const rest = drafts.filter(({ change }) => change.kind !== "account");
  return accounts.length === 0 ? rest : [{ refs: accounts.flatMap(({ refs }) => refs), change: Object.assign({ kind: "account" as const }, ...accounts.map(({ change }) => change)) as ImportSettingChange }, ...rest];
}

/** 選んだ項目ごとの変更の下書きと、案に入れない項目 */
function draftsOf(selected: readonly Ref[], backup: SettingsBackupResult, destinations: Destinations): { readonly drafts: readonly Draft[]; readonly refused: Refused[] } {
  const drafts: Draft[] = [];
  const refused: Refused[] = [];
  const notified = new Set<string>();
  for (const ref of selected) {
    const isHere = (one: Ref): boolean => one.file === ref.file && one.index === ref.index;
    const refuse = (reason: string): unknown => refused.push({ ...ref, change: null, reason });
    // シークレットは案にせず、登録し直すものとして別に返す
    if (ref.file === "secrets" && backup.secrets.some(({ index }) => index === ref.index)) continue;
    const difference = backup.differences.find(isHere);
    if (difference === undefined) {
      refuse(backup.refused.find(isHere)?.reason ?? "nothing_to_change");
      continue;
    }
    if (difference.file === "account" && difference.backup.key === "notification") {
      // 同じ種類の受け取り方は、通知先に 1 つしか当てられない
      if (notified.has(difference.backup.kind)) {
        refuse("duplicated");
        continue;
      }
      notified.add(difference.backup.kind);
    }
    const { changes, reasons } = draftOf(difference, destinations);
    drafts.push(...changes.map((change) => ({ refs: [ref], change })));
    for (const reason of changes.length + reasons.length === 0 ? ["nothing_to_change"] : reasons) refuse(reason);
  }
  return { drafts: withOneAccountChange(drafts), refused };
}

type Planned = Omit<SettingPlanChange, "change"> & { readonly change: ImportSettingChange };

/** 変更を、確定で呼ぶ操作で書かずに確かめ、案の変更にする。断られたら理由だけを返す */
async function plannedOf(deps: LocalDeps, ctx: HandlerContext, userId: Id<"usr">, draft: ImportSettingChange): Promise<Planned | { readonly reason: string }> {
  const parsed = importSettingChange.safeParse(draft);
  if (!parsed.success) return { reason: "item_invalid" };
  const change = parsed.data;
  if (change.kind === "project_create") {
    const reason = await newProjectRefusal(ctx.db, userId, change);
    return reason === null ? { change, before: {}, names: NO_NAMES, state: "open" } : { reason };
  }
  const prepared = await prepare(operateOf(deps), ctx, userId, change);
  return prepared.ok ? { change, before: prepared.call.before, names: prepared.call.names, state: "open" } : { reason: String(prepared.output.result["reason"]) };
}

export const settingPlanImportHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const { commit, items } = raw as Asked;
    const userId = personOf(ctx);
    const home = await workProjectOf(ctx.db, userId);
    if (home === null) return failedWith("not_found");
    return readingBackup(deps, ctx, { userId, projectId: home.row.project_id }, async (backup) => {
      // 本人が差分を読んだ後に控えが進んでいれば、同じ位置が別の項目を指すので、読み直してもらう。既定のブランチに無いコミットも、ここで断る
      if (backup.commit !== commit) return failedWith("state_mismatch");
      const selected = [...new Map(items.map((ref) => [`${ref.file}/${ref.index}`, ref])).values()];
      const { drafts, refused } = draftsOf(selected, backup, await destinationsOf(ctx.db, userId));
      const planning = planningContextOf(ctx.db, ctx.clock, userId);
      const changes: Planned[] = [];
      const refuse = ({ refs, change }: Draft, why: Reason): unknown => refused.push(...refs.map((ref) => ({ ...ref, change: change.kind, ...why })));
      for (const [i, draft] of drafts.entries()) {
        if (changes.length === SETTING_PLAN_CHANGES_MAX) {
          const rest = drafts.slice(i);
          const over = capacityFor("setting_import_changes", changes.length + rest.length, SETTING_PLAN_CHANGES_MAX);
          for (const left of rest) refuse(left, { reason: "too_many_changes" satisfies SettingImportRefusal, capacity: over });
          break;
        }
        const planned = await plannedOf(deps, planning, userId, draft.change);
        if ("reason" in planned) refuse(draft, planned);
        else changes.push(planned);
      }
      const secrets = backup.secrets.filter(({ index }) => selected.some((ref) => ref.file === "secrets" && ref.index === index));
      const plan = changes.length === 0 ? { planId: null, writes: [] } : await planWrites(ctx.db, ctx.clock, { user_id: userId, changes });
      return { result: { ok: true, item: { plan_id: plan.planId, refused, secrets } }, writes: plan.writes };
    });
  };
