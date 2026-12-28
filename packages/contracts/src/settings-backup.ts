import { z } from "zod";
import { idOf, UUID_V7_PATTERN } from "./ids.ts";
import { heldAccountGroup } from "./rows/account-groups.ts";
import { ndfWrittenSetting } from "./rows/local.ts";
import type { ImportSettingChange } from "./rows/local/setting-proposals.ts";
import { destinationKind, digestHours } from "./rows/notices.ts";
import { secretDelivery, secretKind, secretName } from "./rows/secrets.ts";
import { valueRefusal } from "./secret-rules.ts";
import { isSecretKey, secretShapeIn } from "./secret-shapes.ts";
import { colorTheme, conversationLanguage, githubRepo, languageTag, timeZone, utcDateTime } from "./values.ts";

// ndf-home の settings/ に置く、設定の控えのファイルの形と検査（docs/nd-factory/detail/settings-backup.md の「ndf-home の控えと引継ぎ」）。
// 正本はサーバーの DB で、控えは別のサーバーへ引き継ぐための写しである。書くときも読むときも同じ検査を通し、秘密の値・PC に固有の値・
// メールアドレス・サーバーの URL・AWS の値を含む項目を外す（I43）。外した理由に、値は含めない

/** 控えのファイルの場所（リポジトリの根から） */
export const SETTINGS_BACKUP_PATHS = {
  ndf_user: "settings/ndf/user.json",
  account: "settings/nd-factory/account.json",
  teams: "settings/nd-factory/teams.json",
  projects: "settings/nd-factory/projects.json",
  secrets: "settings/nd-factory/secrets.json",
} as const;
export type SettingsBackupFile = keyof typeof SETTINGS_BACKUP_PATHS;

const parseJson = (text: string): { readonly value: unknown } | null => {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return null;
  }
};

const name = z.string().min(1).max(100);
const teamId = idOf("team");
const projectId = idOf("prj");
const secret = { name: secretName, kind: secretKind, delivery: secretDelivery };
// 渡すプロジェクト。置き場がプロジェクトなら、その 1 つだけに渡すので持たない
const secretProjects = { project_ids: z.array(projectId) };

// ファイルごとの項目 1 つの形。どれも知らないキーを受けない。team_id と project_id は、ファイルの間で項目を結ぶ、書いたサーバーの ID
export const SETTINGS_BACKUP_ITEMS = {
  // ユーザーのスコープの ndf設定。value は値の JSON の文字列（DB の正本と同じ形）
  ndf_user: ndfWrittenSetting.refine(({ value }) => parseJson(value) !== null, { message: "value が JSON でない" }),
  // 選んでいない設定は、項目を持たない。通知は種類と受け取り方だけで、宛先を持たない
  account: z.discriminatedUnion("key", [
    z.strictObject({ key: z.literal("language"), value: languageTag }),
    z.strictObject({ key: z.literal("conversation_language"), value: conversationLanguage }),
    z.strictObject({ key: z.literal("time_zone"), value: timeZone }),
    z.strictObject({ key: z.literal("color_theme"), value: colorTheme }),
    z.strictObject({ key: z.literal("notification"), kind: destinationKind, show_details: z.boolean(), digest: z.boolean(), digest_hours: digestHours }),
  ]),
  teams: z.strictObject({ team_id: teamId, name, solo: z.literal(true).optional() }),
  projects: z.strictObject({
    project_id: projectId,
    team_id: teamId,
    name,
    // github_id は GitHub の数の ID。数の ID を持たない前の行から書いた項目には無い
    repositories: z.array(z.strictObject({ github_id: z.int().min(1).optional(), github_repo: githubRepo, primary: z.boolean() })),
    shared_documents: githubRepo.optional(),
  }),
  secrets: z.discriminatedUnion("holder", [
    // account_group は ID か any。名前は書かない（控えはミッションのセッションの AI も読む）。初めのアカウントグループのものと前からの控えには無い
    z.strictObject({ holder: z.literal("user"), ...secret, ...secretProjects, account_group: heldAccountGroup.optional() }),
    z.strictObject({ holder: z.literal("team"), team_id: teamId, ...secret, ...secretProjects }),
    z.strictObject({ holder: z.literal("project"), project_id: projectId, ...secret }),
  ]),
} satisfies Record<SettingsBackupFile, z.ZodType>;
export type SettingsBackupItem<F extends SettingsBackupFile> = z.infer<(typeof SETTINGS_BACKUP_ITEMS)[F]>;

/** 控えを書いたサーバーのランダムな ID と、書いた時刻 */
const stamp = { server_id: z.uuid(), written_at: utcDateTime };
const backupStamp = z.strictObject(stamp);
export type SettingsBackupStamp = z.infer<typeof backupStamp>;
const backupFile = z.strictObject({ ...stamp, items: z.array(z.unknown()) });

/** 項目を外した理由。shape_invalid は形の合わない値、machine_value は PC・セッション・通知先の ID、server_value は URL と AWS の値 */
export const SETTINGS_BACKUP_REFUSALS = ["unknown_key", "shape_invalid", "secret_like", "machine_value", "email", "server_value"] as const;
export type SettingsBackupRefusal = (typeof SETTINGS_BACKUP_REFUSALS)[number];

const MACHINE_ID = new RegExp(`(?:mch|ses|dst)_${UUID_V7_PATTERN}`, "i");
const EMAIL = /[^\s@]@[^\s@]+\.[a-z]/i;
// ARN・アクセスキー・資源の ID・端点のホスト名。アカウント ID は、UUID の最後の 12 桁と取り違えないよう、UUID を除いてから見る
const AWS_VALUE = /\barn:aws|(?:AKIA|ASIA)[0-9A-Z]{16}|\b(?:vpc|subnet|sg|i|vol|snap|ami|igw|rtb|eni|nat|eipalloc|lt)-(?:[0-9a-f]{17}|[0-9a-f]{8})\b|\.(?:amazonaws\.com|on\.aws|cloudfront\.net|amazoncognito\.com)\b/i;
const AWS_ACCOUNT = /(?<!\d)\d{12}(?!\d)/;
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;

/** 控えに入れない文字を含む理由。無ければ null */
function textRefusal(text: string): SettingsBackupRefusal | null {
  if (secretShapeIn(text) !== null || valueRefusal(text) !== null) return "secret_like";
  if (MACHINE_ID.test(text)) return "machine_value";
  // URL は、どのサーバーのものかを読む側が見分けられないので、どれも受けない
  if (text.includes("://") || AWS_VALUE.test(text) || AWS_ACCOUNT.test(text.replace(UUID, ""))) return "server_value";
  return EMAIL.test(text) ? "email" : null;
}

// 値の中の文字列と、秘密の値を持つ名前のキーを調べる
function valueRefusalIn(value: unknown): SettingsBackupRefusal | null {
  if (typeof value === "string") return textRefusal(value);
  if (value === null || typeof value !== "object") return null;
  for (const [key, inner] of Object.entries(value)) {
    const refusal = isSecretKey(key) ? "secret_like" : (textRefusal(key) ?? valueRefusalIn(inner));
    if (refusal !== null) return refusal;
  }
  return null;
}

// ndf設定の値は JSON の文字列なので、\u で書いた文字も見つかるよう、読んだ値も調べる
const ndfRefusal = ({ key, value }: Pick<SettingsBackupItem<"ndf_user">, "key" | "value">): SettingsBackupRefusal | null => valueRefusalIn({ [key]: parseJson(value)?.value });

/** 取り込みの案の変更に、控えに入れない文字を含む理由。無ければ null。通知先の ID は、控えの値でなくこのサーバーが引き当てたものなので調べない */
export function importRefusal(change: ImportSettingChange): SettingsBackupRefusal | null {
  if (change.kind === "ndf_user_setting") return valueRefusalIn(change) ?? ndfRefusal(change);
  return change.kind === "notification_target" ? null : valueRefusalIn(change);
}

type Checked<F extends SettingsBackupFile> = { readonly ok: true; readonly item: SettingsBackupItem<F> } | { readonly ok: false; readonly reason: SettingsBackupRefusal };

const shapeReason = ({ issues }: z.ZodError): "unknown_key" | "shape_invalid" => (issues.some((issue) => issue.code === "unrecognized_keys") ? "unknown_key" : "shape_invalid");

function checkItem<F extends SettingsBackupFile>(file: F, raw: unknown): Checked<F> {
  const parsed = SETTINGS_BACKUP_ITEMS[file].safeParse(raw);
  if (!parsed.success) return { ok: false, reason: shapeReason(parsed.error) };
  const refusal = valueRefusalIn(parsed.data) ?? (file === "ndf_user" ? ndfRefusal(parsed.data as SettingsBackupItem<"ndf_user">) : null);
  return refusal === null ? { ok: true, item: parsed.data as SettingsBackupItem<F> } : { ok: false, reason: refusal };
}

/** 外した項目。index は、渡した並びかファイルの items の中の位置（0 から） */
export type RefusedBackupItem = { readonly index: number; readonly reason: SettingsBackupRefusal };
type CheckedItems<F extends SettingsBackupFile> = { readonly items: readonly SettingsBackupItem<F>[]; readonly refused: readonly RefusedBackupItem[] };

function checkItems<F extends SettingsBackupFile>(file: F, raw: readonly unknown[]): CheckedItems<F> {
  const items: SettingsBackupItem<F>[] = [];
  const refused: RefusedBackupItem[] = [];
  raw.forEach((one, index) => {
    const checked = checkItem(file, one);
    if (checked.ok) items.push(checked.item);
    else refused.push({ index, reason: checked.reason });
  });
  return { items, refused };
}

/** 控えに入れられない項目と理由。このサーバーの今の設定を応答に出す前にも、同じ検査で調べる */
export const refusedBackupItems = <F extends SettingsBackupFile>(file: F, given: readonly SettingsBackupItem<F>[]): readonly RefusedBackupItem[] => checkItems(file, given).refused;

/** 控えのファイル 1 つの文を作る。検査に通らない項目は書かず、refused に理由を返す */
export function writeSettingsBackup<F extends SettingsBackupFile>(file: F, by: SettingsBackupStamp, given: readonly SettingsBackupItem<F>[]): { readonly text: string; readonly refused: readonly RefusedBackupItem[] } {
  const { items, refused } = checkItems(file, given);
  return { text: `${JSON.stringify({ ...backupStamp.parse(by), items }, null, 2)}\n`, refused };
}

/** ファイルの全体を受けない理由 */
export const SETTINGS_BACKUP_FILE_REFUSALS = ["not_json", "unknown_key", "shape_invalid"] as const;
export type SettingsBackupRead<F extends SettingsBackupFile> = ({ readonly ok: true } & SettingsBackupStamp & CheckedItems<F>) | { readonly ok: false; readonly reason: (typeof SETTINGS_BACKUP_FILE_REFUSALS)[number] };

/** 控えのファイル 1 つの文を読む。ファイルの外側の形が違えば全体を受けず、項目は 1 つずつ検査して、取り込めないものだけを理由付きで外す */
export function readSettingsBackup<F extends SettingsBackupFile>(file: F, text: string): SettingsBackupRead<F> {
  const json = parseJson(text);
  if (json === null) return { ok: false, reason: "not_json" };
  const parsed = backupFile.safeParse(json.value);
  if (!parsed.success) return { ok: false, reason: shapeReason(parsed.error) };
  const { items, ...by } = parsed.data;
  return { ok: true, ...by, ...checkItems(file, items) };
}
