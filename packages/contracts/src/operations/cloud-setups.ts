import { z } from "zod";
import { awsSso } from "../aws-sso.ts";
import { cloudName } from "../cloud-federation.ts";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { itemWith, okItem } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { authPublicKey, authUrl, authUserCode, sealedCode } from "../rows/local.ts";
import { CLOUD_SETUP_TARGETS_MAX, cloudSetupBefore, cloudSetupCandidateChoice, cloudSetupCheck, cloudSetupChoice, cloudSetupMissing, cloudSetupProblem, cloudSetupSaved, cloudSetupState, cloudSetupStep, cloudSetupTarget } from "../rows/local/cloud-setups.ts";
import { at } from "./fields.ts";
import { CLOSED_IN_TAB, IDEMPOTENT, missionClosed, OWNER_ONLY, ownedBy } from "./marks.ts";
import { one, uuid } from "./samples.ts";

// F44: クラウドの自動設定（docs/nd-factory/detail/secrets.md の「自動設定の操作と行」）。準備は、チームのオーナーで PC の持ち主でもある人だけが進める。
// どれも指示を残すだけで、ログインと作ることは PC の nd ランタイムが行う
const { read, human } = ownedBy("#4208");

const PROJECT = `prj_${uuid(0xea01)}`;
const SETUP = (n: number): string => `cst_${uuid(0xea10 + n)}`;

const setup = z.strictObject({
  setup_id: idOf("cst"),
  cloud: cloudName,
  machine_id: idOf("mch"),
  // 期限を過ぎた準備は、problem が expired の failed で返す
  state: cloudSetupState,
  // ログインの URL・コード・公開鍵と、ログインした人の名前。本人のログインにだけ返し、委任と AI には null にする
  url: authUrl.nullable(),
  user_code: authUserCode.nullable(),
  public_key: authPublicKey.nullable(),
  signed_in_as: z.string().nullable(),
  // 貼り付けたコードを渡し終えたか
  code_sent: z.boolean(),
  targets: z.array(cloudSetupTarget).max(CLOUD_SETUP_TARGETS_MAX),
  // targets に入らなかった対象の数
  remaining_targets: z.int().nonnegative(),
  target: cloudSetupChoice.nullable(),
  check: cloudSetupCheck.nullable(),
  // 実行の今の段。止まった後は、止まった段。まだ知らせが無ければ null
  step: cloudSetupStep.nullable(),
  problem: cloudSetupProblem.nullable(),
  // problem が denied のときの、足りない権限。名前が分からなければ空
  missing_permissions: cloudSetupMissing,
  // 始めた時の連携の値。「元に戻す」で戻す
  before: cloudSetupBefore.nullable(),
  // state が saved のときの、保存したロールかプロバイダと今の権限
  saved: cloudSetupSaved.nullable(),
  created_at: at,
  expires_at: at,
});
type Setup = z.infer<typeof setup>;

const setupOf = (n: number, over: Partial<Setup>): Setup => ({
  setup_id: SETUP(n),
  cloud: "aws",
  machine_id: `mch_${uuid(0xea02)}`,
  state: "requested",
  url: null,
  user_code: null,
  public_key: null,
  signed_in_as: null,
  code_sent: false,
  targets: [],
  remaining_targets: 0,
  target: null,
  check: null,
  step: null,
  problem: null,
  missing_permissions: [],
  before: null,
  saved: null,
  created_at: "2026-01-03T00:00:00.000Z",
  expires_at: "2026-01-03T00:30:00.000Z",
  ...over,
});

const CHECK: NonNullable<Setup["check"]> = {
  revision: 1,
  account: { number: "123456789012", id: null },
  candidates: [{ value: "arn:aws:iam::123456789012:role/example", service_account: null, created: false, permissions: ["ReadOnlyAccess"], more_permissions: 0 }],
  more_candidates: 0,
  undecided: 0,
  hidden: false,
};

const CREATE_FIELDS = z.discriminatedUnion("cloud", [
  // portal は、会社のアクセスポータルでログインするときだけ渡す
  z.strictObject({ cloud: z.literal("aws"), machine_id: idOf("mch"), portal: awsSso.nullable() }),
  z.strictObject({ cloud: z.literal("gcp"), machine_id: idOf("mch") }),
]);
const CODE_FIELDS = z.strictObject({ sealed: sealedCode });
// candidate は、この候補を使うならその値、新しく作るなら null
const CONFIRM_FIELDS = z.strictObject({ revision: cloudSetupCheck.shape.revision, candidate: cloudSetupCandidateChoice.nullable() });
const NO_FIELDS = z.strictObject({});

// どの要素もプロジェクトとクラウドを持つので、断った操作の記録にも、どのクラウドの準備かが残る
const TARGET = { project_id: idOf("prj"), cloud: cloudName, setup_id: idOf("cst") };
const result = okItem(z.strictObject({ setup_id: idOf("cst"), state: cloudSetupState }));
const done = (n: number, state: Setup["state"]) => one({ setup_id: SETUP(n), state });

const PERSON_ONLY = { ...OWNER_ONLY, ...CLOSED_IN_TAB, ...missionClosed("/p/{project_id}/settings?item=cloud-federation"), auditKeys: ["project_id", "setup_id", "machine_id", "cloud"] } as const;

export const CLOUD_SETUP_OPERATIONS = [
  // プロジェクトのクラウドごとに、呼んだ人が最後に始めた準備を返す
  read("cloud_setups.get", ["F44"], {
    item: z.strictObject({ project_id: idOf("prj") }),
    reasons: [FEATURE_DISABLED],
    result: okItem(z.strictObject({ project_id: idOf("prj"), setups: z.array(setup).max(cloudName.options.length) })),
    examples: {
      normal: [
        one({
          project_id: PROJECT,
          setups: [
            setupOf(1, { state: "confirming", signed_in_as: "ops@example.com", code_sent: true, check: CHECK }),
            setupOf(2, { cloud: "gcp", state: "waiting", url: "https://accounts.google.com/o/oauth2/auth?code=true", public_key: `B${"A".repeat(86)}` }),
          ],
        }),
      ],
      edge: [one({ project_id: PROJECT, setups: [] }), one({ project_id: PROJECT, setups: [setupOf(3, { state: "failed", problem: "expired" })] })],
    },
  }),
  human("cloud_setups.create", ["F44"], "cloud_setups.get", { ...PERSON_ONLY, ...IDEMPOTENT }, {
    fields: CREATE_FIELDS,
    item: itemWith(CREATE_FIELDS, { project_id: idOf("prj"), idempotency_key: uuidValue }),
    sameTarget: "item",
    result,
    reasons: [
      FEATURE_DISABLED,
      { code: "cloud_federation_unconfigured", status: 409, when: "always", ground: "off" },
      { code: "runtime_outdated", status: 409, when: "always", ground: "wait" },
      // 同じプロジェクトの同じクラウドの準備が動いている。ほかのオーナーか、別の PC で始めたものも含む
      { code: "cloud_setup_in_progress", status: 409, when: "always", ground: "wait" },
    ],
    examples: { normal: [done(4, "requested")], edge: [] },
  }),
  human("cloud_setups.code", ["F44"], "cloud_setups.get", { ...PERSON_ONLY, secretInput: true }, {
    fields: CODE_FIELDS,
    item: itemWith(CODE_FIELDS, TARGET),
    sameTarget: ["setup_id"],
    result,
    reasons: [FEATURE_DISABLED],
    examples: { normal: [done(2, "waiting")], edge: [] },
  }),
  human("cloud_setups.target", ["F44"], "cloud_setups.get", PERSON_ONLY, {
    fields: cloudSetupChoice,
    item: itemWith(cloudSetupChoice, TARGET),
    sameTarget: ["setup_id"],
    result,
    reasons: [FEATURE_DISABLED],
    examples: { normal: [done(1, "choosing")], edge: [] },
  }),
  // 見せた内容の番号が最新でなければ version_mismatch で断る
  human("cloud_setups.confirm", ["F44"], "cloud_setups.get", PERSON_ONLY, {
    fields: CONFIRM_FIELDS,
    item: itemWith(CONFIRM_FIELDS, TARGET),
    sameTarget: ["setup_id"],
    result,
    // 候補があるのに選んでいないか、見せた候補に無い
    reasons: [FEATURE_DISABLED, { code: "cloud_setup_choice_required", status: 409, when: "always", ground: "corruption" }],
    examples: { normal: [done(1, "running")], edge: [] },
  }),
  human("cloud_setups.cancel", ["F44"], "cloud_setups.get", PERSON_ONLY, {
    fields: NO_FIELDS,
    item: itemWith(NO_FIELDS, TARGET),
    sameTarget: ["setup_id"],
    result,
    reasons: [FEATURE_DISABLED],
    examples: { normal: [done(1, "cancelled")], edge: [] },
  }),
] as const;
