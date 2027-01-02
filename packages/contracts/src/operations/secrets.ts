import { z } from "zod";
import { awsSso, awsSsoChange, ssoRegion } from "../aws-sso.ts";
import { cloudName } from "../cloud-federation.ts";
import { idOf } from "../ids.ts";
import { itemWith, okItem, okList } from "../operation.ts";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { accountGroupRef, heldAccountGroupRef } from "../rows/account-groups.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { SESSION_SECRETS_MAX, sessionContainerState } from "../rows/local.ts";
import { SECRET_PROJECTS_MAX, SECRET_SHARES_MAX, secretDelivery, secretDescription, secretHolderId, secretKind, secretName, secretToolId } from "../rows/secrets.ts";
import { registeredToolId } from "../secret-tools.ts";
import { githubRepo } from "../values.ts";
import { at, version } from "./fields.ts";
import { CLOSED_IN_TAB, IDEMPOTENT, missionClosed, ownedBy, STEP_UP } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, one, PROJECT_A, PROJECT_B, uuid } from "./samples.ts";
import { TEAM_A } from "./team-scope.ts";

// F44: シークレットの登録（docs/nd-factory/detail/secrets.md の「登録する操作」）。値を返すのは secret_values.get だけで、ほかの操作の結果の形・見本・生成物には現れない
const { read, human, humanRead } = ownedBy("#754");

// 置き場。認可は project_id か team_id のある要素を、そのプロジェクトかチームの席で照らす。利用者の置き場は本人だけで、ID を受けない
const USER = { holder: z.literal("user") };
const PROJECT = { holder: z.literal("project"), project_id: idOf("prj") };
const TEAM = { holder: z.literal("team"), team_id: idOf("team") };

// 一覧の行。値はあるかどうかだけを返し、末尾・長さ・ハッシュのような、値を当てる手掛かりを返さない
const secretItem = z.strictObject({
  secret_id: idOf("sec"),
  holder_id: secretHolderId,
  name: secretName,
  kind: secretKind,
  delivery: secretDelivery,
  description: secretDescription.nullable(),
  // 渡すプロジェクトのうち、今見えるもの。置き場がプロジェクトなら null
  project_ids: z.array(idOf("prj")).nullable(),
  has_value: z.boolean(),
  // ツールの ID。行に無ければ、名前がツールの決まった名前のものだけに入る
  tool: secretToolId.nullable(),
  // 値を入れ替えた日時。記録が無ければ null
  value_updated_at: at.nullable(),
  // AWS の開始 URL とリージョンの 2 つで登録したものの、SSO のリージョン。ほかは null。開始 URL は返さない
  sso_region: ssoRegion.nullable(),
  // 入っているアカウントグループ。default は初めのもの、any は「どのグループでも使う」。本人の置き場でなければ null
  account_group: heldAccountGroupRef.nullable(),
  updated_by: idOf("usr"),
  updated_at: at,
  version,
  // 置き場のプロジェクトから渡している先（#3674）。project_ids は呼んだ主体に見える渡し先。has_unseen は見えない渡し先もあるかで、チームの持ち主本人のログインで読んだときだけある。返すことが無ければ付けない
  shared: z.strictObject({ project_ids: z.array(idOf("prj")).max(SECRET_SHARES_MAX), has_unseen: z.boolean().optional() }).optional(),
  // ほかのプロジェクトから渡されたもの。updated_by と updated_at は渡した人と時刻で、元のプロジェクトとチームは返さない
  received: z.literal(true).optional(),
});
type SecretItem = z.infer<typeof secretItem>;

const secret = (n: number, over: Partial<SecretItem>): SecretItem => ({
  secret_id: `sec_${uuid(0xf400 + n)}`,
  holder_id: TEAM_A,
  name: "ACME_REGISTRY_TOKEN",
  kind: "env",
  delivery: "always",
  description: null,
  project_ids: [PROJECT_A],
  has_value: true,
  tool: null,
  value_updated_at: null,
  sso_region: null,
  account_group: null,
  updated_by: `usr_${uuid(1)}`,
  updated_at: "2026-01-01T00:00:00.000Z",
  version: 1,
  ...over,
});
const SECRETS = [secret(1, {}), secret(2, { name: "NPM_CONFIG_USERCONFIG", kind: "file", delivery: "ask", description: "社内のレジストリの設定", tool: "npmrc", value_updated_at: "2026-01-01T00:00:00.000Z" })];

// 値の上限（SECRET_VALUE_MAX_BYTES）は操作だけが照らし、超えたら value_too_long を今の値・上限・減らし方と一緒に返す。
// ここの文字の数は、異常に大きい入力を止めるだけの、ゆるい上限にする。環境変数に入れられない NUL は受けない
const VALUE_INPUT_MAX_CHARS = 1_048_576;
// eslint-disable-next-line no-control-regex
const value = z.string().min(1).max(VALUE_INPUT_MAX_CHARS).regex(/^[^\u0000]*$/);
// 名前が AWS_CONFIG_FILE のファイルは、設定ファイルの中身の代わりに、開始 URL とリージョンの組でも受ける。ほかの名前と種類では操作が断る。
// 変更で片方だけを送れるのは、組で登録したものだけ（ほかは value_required）
const newValue = z.union([value, awsSso]);
const changedValue = z.union([value, awsSsoChange]);

// tool が無ければ description が要る（操作が description_required で断る）
const create = { name: secretName, kind: secretKind, delivery: secretDelivery, description: secretDescription.optional(), tool: registeredToolId.optional() };
const projects = { project_ids: z.array(idOf("prj")).max(SECRET_PROJECTS_MAX) };

// 入れるアカウントグループ（docs/nd-factory/work-teams.md の「保存する形と操作」）。利用者の置き場だけが受ける。登録で省けるのは、アカウントグループが 1 つの人と、
// ミッションのセッションの AI（そのセッションのものに入る）。変更で省くと、今のまま
const group = { account_group: heldAccountGroupRef.optional() };

// 値を省けるのは置き場がプロジェクトのときだけ。要る名前を知らせるための、値の無いシークレットになる
const CREATE_FIELDS = z.discriminatedUnion("holder", [
  z.strictObject({ ...USER, ...create, ...projects, ...group, value: newValue }),
  z.strictObject({ ...PROJECT, ...create, value: newValue.optional() }),
  z.strictObject({ ...TEAM, ...create, ...projects, value: newValue }),
]);

// 送った項目だけを変える。description は null で消す。値があるものの kind は、値と一緒に変える。名前は変えられない。
// project_ids は今選べるプロジェクトの分だけを置き換え、選べないものは行に残す
const update = { kind: secretKind.optional(), delivery: secretDelivery.optional(), description: secretDescription.nullable().optional(), value: changedValue.optional() };
const updateProjects = { project_ids: projects.project_ids.optional() };
const UPDATE_FIELDS = z.discriminatedUnion("holder", [
  z.strictObject({ ...USER, ...update, ...updateProjects, ...group }),
  z.strictObject({ ...PROJECT, ...update }),
  z.strictObject({ ...TEAM, ...update, ...updateProjects }),
]);

const TARGET_FIELDS = z.discriminatedUnion("holder", [z.strictObject(USER), z.strictObject(PROJECT), z.strictObject(TEAM)]);

// 一覧は、アカウントグループ 1 つに絞れる
const LIST_FIELDS = z.discriminatedUnion("holder", [z.strictObject({ ...USER, ...group }), z.strictObject(PROJECT), z.strictObject(TEAM)]);

const AUDITED = { auditKeys: ["secret_id", "project_id", "team_id", "account_group"] };

const WRITE_REASONS = [
  // アカウントグループを指したのに、トグル account_groups が Off
  FEATURE_DISABLED,
  { code: "value_too_long", status: 400, when: "always", ground: "capacity" },
  // 長く使えるクラウドのキー
  { code: "cloud_key_not_allowed", status: 400, when: "always", ground: "visibility" },
  // 用途の欄に、秘密の値の形の文字がある
  { code: "description_looks_secret", status: 400, when: "always", ground: "visibility" },
] as const;

// 指した名前が、ほかのプロジェクトから渡されたもの（#3674）。値の変更も渡すことも、登録した元のプロジェクトでだけできる
const RECEIVED_SECRET = { code: "received_secret", status: 409, when: "always", ground: "corruption" } as const;

// プロジェクトのシークレットを、値を写さずに別のプロジェクトでも使えるようにする操作（docs/nd-factory/detail/secrets.md の「別のプロジェクトへの渡し」）。
// project_id は、呼んだ人が操作する側のプロジェクト。操作の記録は、この側ともう一方の側に 1 行ずつ残す
const SHARE_FIELDS = z.strictObject({ project_id: idOf("prj"), name: secretName, to_project_id: idOf("prj") });
// from は元の側から渡し先 1 つを、from_unseen は元の側から見えない渡し先のすべてを、to は渡し先の側（project_id が渡し先）から取りやめる
const UNSHARE_ITEM = z.discriminatedUnion("side", [
  z.strictObject({ side: z.literal("from"), project_id: idOf("prj"), secret_id: idOf("sec"), to_project_id: idOf("prj") }),
  z.strictObject({ side: z.literal("from_unseen"), project_id: idOf("prj"), secret_id: idOf("sec") }),
  z.strictObject({ side: z.literal("to"), project_id: idOf("prj"), secret_id: idOf("sec") }),
]);
const SHARE_AUDITED = { auditKeys: ["secret_id", "project_id"] };

// 始めるセッションに証明を渡せるクラウドの行。渡し方の決め方はシークレットと同じ
const sessionCloudItem = z.strictObject({
  cloud: cloudName,
  // このリポジトリでの渡し方。公開リポジトリか、公開かどうかが分からなければ ask にする
  delivery: secretDelivery,
});

// 始めるセッションに渡せるシークレットの一覧の行。同じ名前は、勝つ 1 つだけを返す
const sessionSecretItem = z.strictObject({
  secret_id: idOf("sec"),
  holder: z.enum(["user", "project", "team"]),
  name: secretName,
  kind: secretKind,
  // このリポジトリでの渡し方。公開リポジトリか、公開かどうかが分からなければ ask にする
  delivery: secretDelivery,
  // どの置き場にも値が無ければ false
  has_value: z.boolean(),
  // 本人が「どのグループでも使う」にしたもの。本人のログインで読んだときだけある
  any_group: z.literal(true).optional(),
});
const sessionSecret = (n: number, over: Partial<z.infer<typeof sessionSecretItem>>): z.infer<typeof sessionSecretItem> => ({
  secret_id: `sec_${uuid(0xf400 + n)}`,
  holder: "team",
  name: "ACME_REGISTRY_TOKEN",
  kind: "env",
  delivery: "always",
  has_value: true,
  ...over,
});

// 動いているセッションへ後から足すシークレット（docs/nd-factory/detail/secrets.md の「渡す操作」）。応答は、セッションと今の状態
const GIVE_FIELDS = z.strictObject({ secret_ids: z.array(idOf("sec")).min(1).max(SESSION_SECRETS_MAX) });
const givenTo = z.strictObject({ session_id: idOf("ses"), state: sessionContainerState });

// その人のセッションへ渡したことのある、プロジェクトとチームのシークレット
const givenSecretItem = z.strictObject({ secret_id: idOf("sec"), name: secretName, given_at: at });

export const SECRET_OPERATIONS = [
  read("secrets.list", ["F44"], {
    item: itemWith(LIST_FIELDS, pageItem),
    result: okList(secretItem),
    rowId: "secret_id",
    examples: { normal: [list(SECRETS)], edge: [list([secret(3, { holder_id: PROJECT_A, project_ids: null, has_value: false }), secret(5, { holder_id: PROJECT_A, name: "ACME_API_KEY", project_ids: null, shared: { project_ids: [PROJECT_B], has_unseen: false } }), secret(6, { holder_id: PROJECT_A, name: "ACME_DATABASE_URL", project_ids: null, received: true })])] },
  }),
  human("secrets.create", ["F44"], "secrets.list", { ...IDEMPOTENT, ...AUDITED, secretInput: true }, {
    fields: CREATE_FIELDS,
    item: itemWith(CREATE_FIELDS, { idempotency_key: uuidValue }),
    sameTarget: "item",
    secretFields: ["value"],
    result: okItem(secretItem),
    reasons: [{ code: "name_taken", status: 409, when: "always", ground: "corruption" }, RECEIVED_SECRET, { code: "name_not_allowed", status: 400, when: "always", ground: "corruption" }, { code: "description_required", status: 400, when: "always", ground: "corruption" }, { code: "account_group_required", status: 400, when: "always", ground: "corruption" }, ...WRITE_REASONS],
    examples: { normal: [one(secret(4, { name: "ACME_API_KEY" }))], edge: [] },
  }),
  human("secrets.update", ["F44"], "secrets.list", { ...AUDITED, secretInput: true }, {
    fields: UPDATE_FIELDS,
    item: itemWith(UPDATE_FIELDS, { secret_id: idOf("sec"), version }),
    sameTarget: ["secret_id"],
    result: okItem(secretItem),
    // account_group_plan_required は、ミッションのセッションの AI が、自分のセッションのものでないアカウントグループへ直に移そうとしたとき。設定の案（secret_move）にする
    reasons: [{ code: "value_required", status: 400, when: "always", ground: "corruption" }, { code: "name_taken", status: 409, when: "always", ground: "corruption" }, { code: "account_group_plan_required", status: 403, when: "always", ground: "identity" }, ...WRITE_REASONS],
    examples: { normal: [one({ ...SECRETS[0]!, delivery: "ask", version: 2 })], edge: [] },
  }),
  human("secrets.delete", ["F44"], "secrets.list", AUDITED, {
    item: itemWith(TARGET_FIELDS, { secret_id: idOf("sec"), version }),
    sameTarget: ["secret_id"],
    result: okItem(z.strictObject({ secret_id: idOf("sec") })),
    examples: { normal: [one({ secret_id: SECRETS[0]!.secret_id })], edge: [] },
  }),
  // 登録済みの値を返す、ただ 1 つの操作（docs/nd-factory/secret-view.md の「API」）。専用の関数だけが受ける。1 回の要求で多くの値を持ち出せないよう、1 件だけを受ける。
  // version は値を読んだ時の版で、直した値で入れ替えるときに secrets.update へ送る
  humanRead("secret_values.get", ["F44"], "secrets.list", { auditKeys: ["secret_id", "project_id", "team_id"], ...missionClosed("/"), ...CLOSED_IN_TAB, ...STEP_UP, maxItems: 1 }, {
    item: itemWith(TARGET_FIELDS, { secret_id: idOf("sec") }),
    targetId: "secret_id",
    result: okItem(z.strictObject({ secret_id: idOf("sec"), value: z.string(), version })),
    reasons: [FEATURE_DISABLED, { code: "too_many_requests", status: 429, when: "always", ground: "wait" }],
    examples: { normal: [one({ secret_id: SECRETS[0]!.secret_id, value: "example-value", version: 1 })], edge: [] },
  }),
  // もう渡してあれば、何も書かずに成功を返す
  human("secret_shares.create", ["F44"], "secrets.list", { ...IDEMPOTENT, ...SHARE_AUDITED, ...missionClosed("/") }, {
    fields: SHARE_FIELDS,
    item: itemWith(SHARE_FIELDS, { idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(z.strictObject({ secret_id: idOf("sec"), to_project_id: idOf("prj") })),
    reasons: [
      // トグル secret_shares が Off。取りやめは止めない
      FEATURE_DISABLED,
      { code: "name_taken", status: 409, when: "always", ground: "corruption" },
      RECEIVED_SECRET,
      { code: "value_required", status: 400, when: "always", ground: "corruption" },
      { code: "too_many_projects", status: 409, when: "always", ground: "capacity" },
    ],
    examples: { normal: [one({ secret_id: SECRETS[0]!.secret_id, to_project_id: PROJECT_B })], edge: [] },
  }),
  human("secret_shares.delete", ["F44"], "secrets.list", { ...SHARE_AUDITED, ...missionClosed("/p/{project_id}/settings?item=secrets") }, {
    item: UNSHARE_ITEM,
    sameTarget: "item",
    result: okItem(z.strictObject({ secret_id: idOf("sec") })),
    examples: { normal: [one({ secret_id: SECRETS[0]!.secret_id })], edge: [] },
  }),
  // account_group は、始めるときに選ぶアカウントグループ。省くと、2 つ以上の人には「どのグループでも使う」ものだけを返す
  // mission は、そのプロジェクトのミッションのセッションに渡るものを読む印。プロジェクトの渡し方と渡すプロジェクトを見ずに、使える本人のシークレットをすべて返す
  read("session_secrets.list", ["F44"], {
    item: z.strictObject({ project_id: idOf("prj"), repository: githubRepo, account_group: accountGroupRef.optional(), mission: z.literal(true).optional() }),
    result: okList(sessionSecretItem),
    rowId: "secret_id",
    examples: {
      normal: [list([sessionSecret(1, {}), sessionSecret(2, { name: "NPM_CONFIG_USERCONFIG", kind: "file", delivery: "ask" }), sessionSecret(3, { name: "ACME_DATABASE_URL", holder: "project", has_value: false })])],
      edge: [list([])],
    },
  }),
  // 動いているセッションへ、選んだシークレットを後から足す。行の secret_ids に足して渡す組の版を上げ、nd ランタイムが次のハートビートで受け取る。
  // 判定は始めるときと同じ（選べないものは state_mismatch、足した後で 64 件を超えれば too_many_secrets）。動いていない・相談のセッションも state_mismatch。
  // 席が無い・ほかのチームへ移したプロジェクトは not_found
  human("session_secrets.give", ["F44"], "session_containers.list", { auditKeys: ["machine_id", "session_id", "secret_ids"] }, {
    fields: GIVE_FIELDS,
    item: itemWith(GIVE_FIELDS, { machine_id: idOf("mch"), session_id: idOf("ses") }),
    sameTarget: ["session_id"],
    result: okItem(givenTo),
    reasons: [
      { code: "repo_not_in_project", status: 409, when: "always", ground: "wait" },
      { code: "team_not_enabled", status: 409, when: "always", ground: "identity" },
      { code: "project_transfer_in_progress", status: 409, when: "always", ground: "wait" },
      { code: "too_many_secrets", status: 409, when: "always", ground: "capacity" },
    ],
    examples: { normal: [one({ session_id: `ses_${uuid(0x51)}`, state: "running" })], edge: [] },
  }),
  // 始める・再開するセッションに 1 時間の証明を渡せるクラウド（docs/nd-factory/detail/secrets.md の「渡し方」）。プロジェクトに連携の設定があるものだけを返す
  read("session_clouds.list", ["F44"], {
    item: z.strictObject({ project_id: idOf("prj"), repository: githubRepo }),
    result: okList(sessionCloudItem),
    rowId: "cloud",
    examples: { normal: [list([{ cloud: "aws", delivery: "always" }, { cloud: "gcp", delivery: "ask" }])], edge: [list([])] },
  }),
  // 席を外す前の確認が出す。チームの持ち主だけが読める
  read("given_secrets.list", ["F44"], {
    item: z.strictObject({ team_id: idOf("team"), user_id: idOf("usr"), ...pageItem }),
    result: okList(givenSecretItem),
    rowId: "secret_id",
    examples: { normal: [list([{ secret_id: SECRETS[0]!.secret_id, name: SECRETS[0]!.name, given_at: "2026-01-02T23:00:00.000Z" }])], edge: [list([])] },
  }),
] as const;
