import { z } from "zod";
import { UUID_V7_PATTERN } from "./ids.ts";
import { ND_RUNTIME_MIN_VERSION } from "./operations/machine-endpoint.ts";
import { environmentKind } from "./values.ts";
import { vapidPublicKey } from "./web-config.ts";

// 設定のファイルの形の正本。JSON Schema と見本はここから作る（scripts/generate.ts）。
// 読む構成要素の無いキーは置かない。キーを足すのは、それを読む部品を足すときだけにする。

// 資源の名前と利用者プールのドメインの頭に付くため、小文字の英数字とハイフンに限る。
// 端のハイフンは名前の区切りと紛れるので許さない
export const PREFIX_SHAPE = /^[a-z0-9][a-z0-9-]{1,18}[a-z0-9]$/;
// 利用者プールのドメインは aws で始められないため、設定の段階で止める
const PREFIX_NOT_AWS = /^(?!aws)/;
const ENVIRONMENT_SHAPE = /^[a-z0-9]{2,10}$/;
const REPOSITORY_SHAPE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// 起点のブランチは push のトリガーの glob へそのまま渡すため、glob の特殊文字を持てない形に限る
const BRANCH_SHAPE = /^[A-Za-z0-9._/-]+$/;
// VPC の CIDR。IPv4 の 4 つの数（先頭の 0 を許さない）と接頭辞の長さ 16〜20。
// 20 より長いと 2 つの AZ の公開と隔離のサブネットが VPC に収まらず、16 より短い VPC は AWS が作らない。
// ホストの部分が 0 でない CIDR（10.80.1.0/16 など）は、書いた人の意図した範囲と作られる範囲がずれるため止める。
// この制約も正規表現に入れ、生成する JSON Schema の pattern（エディタの補完や外の検証）と parseSettings の
// 判定をそろえる。接頭辞の長さ L ごとに、3 つ目の数は 2^(24-L) の倍数、4 つ目の数は 0 に限る
const OCTET = "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";
const VPC_PREFIX_LENGTHS = [16, 17, 18, 19, 20] as const;
function networkTail(length: number): string {
  const step = 2 ** (24 - length);
  const thirds = Array.from({ length: 256 / step }, (_, i) => String(i * step));
  return `(?:${thirds.join("|")})\\.0/${length}`;
}
const VPC_CIDR_SHAPE = new RegExp(`^${OCTET}\\.${OCTET}\\.(?:${VPC_PREFIX_LENGTHS.map(networkTail).join("|")})$`);
const MAX_OPS_EMAILS = 10;
// 署名の鍵の枠の名前（GitHub のサインインの仲介とクラウドの 1 時間の証明）。枠ごとに KMS の鍵を 1 本作り、構成の ID に入る
const SIGNING_KEY_SHAPE = /^[a-z0-9]{1,16}$/;

const email = z.email("メールの形でない");

// 手元のマシンの量の上限と最小の版の既定（docs/nd-factory/detail/machines.md の「異常系」）。
// 保存の量はマシンごと・30 日の窓の中のチャンクの本文の合計、要求はマシンごと・1 分、マシンの台数は利用者ごと
export const LOCAL_LIMIT_DEFAULTS = Object.freeze({
  maxStoredBytes: 1_073_741_824,
  maxRequestsPerMinute: 120,
  maxMachinesPerUser: 10,
});

const MB = 1_048_576;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function semverParts(v: string): [number, number, number] {
  const [a = "0", b = "0", c = "0"] = v.split(".");
  return [Number(a), Number(b), Number(c)];
}

// a が b より古いか
function olderThan(a: string, b: string): boolean {
  const x = semverParts(a);
  const y = semverParts(b);
  for (let i = 0; i < 3; i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  }
  return false;
}

// 最小の版は既定より下げられない（下げると、互換を外した古い nd ランタイムを受けてしまう）。範囲の外と既定より低い版は parseSettings が止める
const localSettings = z.strictObject({
  max_stored_mb_per_machine: z.int("整数にする").min(1, "1 以上にする").max(102_400, "102400 以下にする").optional(),
  max_requests_per_minute: z.int("整数にする").min(30, "30 以上にする").max(6_000, "6000 以下にする").optional(),
  max_machines_per_user: z.int("整数にする").min(1, "1 以上にする").max(100, "100 以下にする").optional(),
  min_runtime_version: z
    .string()
    .regex(SEMVER, "<主>.<副>.<修正> の形にする（例 1.2.3）")
    .refine((v) => !olderThan(v, ND_RUNTIME_MIN_VERSION), `既定の最小の版 ${ND_RUNTIME_MIN_VERSION} より低くできない`)
    .optional(),
});

// 署名の鍵の枠（GitHub のサインインの仲介と、クラウドの 1 時間の証明で同じ規則）。
// 鍵の差し替えは枠を 2 つ並べる間を通るため、枠は 1〜2 個にする。
// 枠の重なりと active_signing_key の所属は JSON Schema に出ず、parseSettings だけが照らす
const signingKeySlots = {
  signing_keys: z
    .array(z.string().regex(SIGNING_KEY_SHAPE, "小文字の英数字で 1〜16 文字にする"))
    .min(1, "1 個以上にする")
    .max(2, "2 個までにする")
    .refine((keys) => new Set(keys).size === keys.length, "枠の名前を重ねない"),
  active_signing_key: z.string(),
};

function activeInSlots(g: { signing_keys: string[]; active_signing_key: string }): boolean {
  return g.signing_keys.includes(g.active_signing_key);
}
const ACTIVE_IN_SLOTS = { path: ["active_signing_key"], message: "signing_keys のどれかにする" };

const githubLogin = z
  .strictObject({
    // GitHub の OAuth App の client ID。人が秘密の器へ client secret を入れた後にだけ書く
    client_id: z.string().min(1, "空にできない").optional(),
    ...signingKeySlots,
  })
  .refine(activeInSlots, ACTIVE_IN_SLOTS);

// 利用者のクラウドへ渡す 1 時間の証明（docs/nd-factory/detail/secrets.md の「1 時間の証明（OIDC）」）の署名の鍵の枠。
// 無ければ、署名の鍵・発行者の公開の端点の関数と経路を作らない
const cloudFederation = z.strictObject(signingKeySlots).refine(activeInSlots, ACTIVE_IN_SLOTS);

// リポジトリを読み書きする GitHub App（docs/operations/idp-and-apps.md の「GitHub App」）。
// 空の {} で秘密の器だけを作り、人が器へ秘密の値を入れた後に app を書く。app が無い間は導入を結べない
const githubApp = z.strictObject({
  app: z
    .strictObject({
      id: z.int("整数にする").min(1, "1 以上にする"),
      client_id: z.string().min(1, "空にできない"),
      // App の公開の URL（https://github.com/apps/<slug>）の最後の部分
      slug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/, "App の URL の最後の部分（小文字の英数字とハイフン）にする"),
    })
    .optional(),
});

// 端末への Web Push（docs/operations/settings.md の「Web Push」）。空の {} で秘密鍵の器だけを作り、人が器へ VAPID の秘密鍵を入れた後に
// 対の公開鍵を書く。公開鍵が無い間は、フロントが端末を通知先に足せない。Slack の通知先は設定が要らない
const webPush = z.strictObject({
  public_key: vapidPublicKey.optional(),
});

// フロントの独自のドメイン（#693）。ACM の証明書の名前は 64 文字までなので、名前も 64 文字までにする。
// ホストゾーンの ID は Route 53 が付ける Z で始まる英大文字と数字
const DOMAIN_NAME_SHAPE = /^(?=.{1,64}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const HOSTED_ZONE_ID_SHAPE = /^Z[A-Z0-9]{1,31}$/;

const webDomain = z.strictObject({
  // フロントを開くドメイン名（例 nd.example.com）。ホストゾーンの名前か、その下の名前にする
  name: z.string().regex(DOMAIN_NAME_SHAPE, "小文字のドメイン名（例 nd.example.com）で 64 文字までにする"),
  // name の A と AAAA と、証明書の検証のレコードを作るホストゾーン
  hosted_zone_id: z.string().regex(HOSTED_ZONE_ID_SHAPE, "Route 53 のホストゾーンの ID（Z で始まる英大文字と数字）にする"),
});

// 確認のロール（docs/nd-factory/detail/pipeline.md の「確認のロール」）を使えるセッション。IAM の ID プロバイダの URL と、
// 信頼の条件に完全な一致で入る。発行者はクエリと末尾の / を持たない https の URL、sub は <チームの ID>:<プロジェクトの ID>
const ISSUER_URL_SHAPE = /^https:\/\/[a-z0-9.-]+(?:\/[A-Za-z0-9._~-]+)*$/;
const FEDERATION_SUBJECT_SHAPE = new RegExp(`^team_${UUID_V7_PATTERN}:prj_${UUID_V7_PATTERN}$`);

// 反映のパイプラインが組み立てたセッションのイメージを置く ECR Public の置き場（docs/nd-factory/detail/pipeline.md の「セッションのイメージ」）。
// public.ecr.aws/<登録の別名>/<名前> の形で、PC はここから匿名で取る
const ECR_PUBLIC_REPOSITORY_SHAPE = /^public\.ecr\.aws\/[a-z0-9][a-z0-9_-]{1,49}\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)*$/;

const sessionImage = z.strictObject({
  repository: z.string().regex(ECR_PUBLIC_REPOSITORY_SHAPE, "public.ecr.aws/<登録の別名>/<名前> の形にする"),
});

// Docker Hub の認証情報を入れた Secrets Manager の秘密の名前。CodeBuild の環境変数が : で区切るので、ARN は受けない
const SECRET_NAME_SHAPE = /^[A-Za-z0-9/_+=.@-]{1,512}$/;

// 持ち主が消すか置き換えることを承認した、データを持つ資源（docs/operations/pipeline-approval.md の「データを持つ資源を置き換えるか消す反映」）。
// 反映の直前の検査が、期限の内にある、論理 ID と種類が同じ資源だけを通す
const approvedDataLoss = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9]{1,255}$/, "CloudFormation の論理 ID（英数字）にする"),
  type: z.string().regex(/^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/, "AWS::<サービス>::<種類> の形にする"),
  until: z.iso.datetime("UTC の日時（例 2026-01-31T00:00:00Z）にする"),
});

const checkRole = z.strictObject({
  issuer_url: z.string().regex(ISSUER_URL_SHAPE, "https:// で始まり、末尾の / とクエリの無い URL にする"),
  subject: z.string().regex(FEDERATION_SUBJECT_SHAPE, "<チームの ID>:<プロジェクトの ID> にする"),
});

export const settingsSchema = z.strictObject({
  prefix: z
    .string()
    .regex(PREFIX_SHAPE, "小文字の英数字とハイフンで 3〜20 文字にし、ハイフンで始めも終えもしない")
    .regex(PREFIX_NOT_AWS, "aws で始められない"),
  environment: z.string().regex(ENVIRONMENT_SHAPE, "小文字の英数字で 2〜10 文字にする"),
  // 人の確定の段階を決める 2 つのキー（docs/nd-factory/detail/api.md の「人の確定の段階」、決定 156）。
  // どちらかが無ければ段階は human。変えられるのは設置を運用する人が設置のコマンドを打つときだけ
  launch_declared: z.boolean("true か false にする").optional(),
  environment_kind: environmentKind.optional(),
  login: z.strictObject({
    // client_id は、人が秘密の器へ本物の値を入れた後にだけ書く。無い間はフロントが設定の待ちを示す
    google: z.strictObject({
      client_id: z.string().min(1, "空にできない").optional(),
    }),
    // 無ければサインインの手段は Google だけになる
    github: githubLogin.optional(),
  }),
  // 無ければ GitHub App を使わず、プロジェクトを作れない
  github_app: githubApp.optional(),
  // 無ければ Web Push を使わない
  web_push: webPush.optional(),
  // 無ければフロントを CloudFront の既定の名前で配る
  domain: webDomain.optional(),
  // 無ければクラウドの 1 時間の証明（OIDC の連携）を使わない
  cloud_federation: cloudFederation.optional(),
  pipeline: z
    .strictObject({
      repository: z.string().regex(REPOSITORY_SHAPE, "<組織>/<名前> の形にする"),
      branch: z.string().regex(BRANCH_SHAPE, "英数字と . _ - / だけにする"),
      notify_emails: z.array(email).optional(),
      // 無ければ確認のロールを作らない。本番の環境には書かない
      check_role: checkRole.optional(),
      // 無ければセッションのイメージを置かず、PC が組み立てる
      session_image: sessionImage.optional(),
      // 無ければ Docker Hub を認証なしで読む。秘密は username と token の 2 つの値を JSON で持つ
      dockerhub_secret: z.string().regex(SECRET_NAME_SHAPE, "Secrets Manager の秘密の名前（英数字と / _ + = . @ - で 512 文字まで。ARN でない）にする").optional(),
      // 配布キーの世代。無ければ 1。上げると次の反映で新しい配布キーを作り、その次の反映で切り替えの宣言を作って替える（docs/operations/pipeline-approval.md の「配布キーを替える手順と戻し方」）
      distribution_key_generation: z.number().int("整数にする").min(1, "1 以上にする").optional(),
      // 無ければ、データを持つ資源を置き換えるか消す反映をすべて止める
      approved_data_loss: z.array(approvedDataLoss).optional(),
    })
    .optional(),
  // ここから下はインフラの資源が読むキー。どれも任意で、無ければ INFRA_DEFAULTS を使う（infraValues）
  network: z
    .strictObject({
      vpc_cidr: z
        .string()
        .regex(VPC_CIDR_SHAPE, "IPv4 の CIDR で、接頭辞の長さを 16〜20 にし、ホストの部分を 0 にする（例 10.80.0.0/16）")
        .optional(),
    })
    .optional(),
  progress_db: z
    .strictObject({
      max_acu: z
        .number()
        .min(1, "1 以上にする")
        .max(16, "16 以下にする")
        .multipleOf(0.5, "0.5 刻みにする")
        .optional(),
    })
    .optional(),
  budget: z
    .strictObject({
      monthly_usd: z.number().int("整数にする").min(1, "1 以上にする").max(100_000, "100000 以下にする").optional(),
      scope: z.enum(["tags", "account"], "tags か account にする").optional(),
    })
    .optional(),
  ops: z
    .strictObject({
      notify_emails: z.array(email).max(MAX_OPS_EMAILS, `${MAX_OPS_EMAILS} 件までにする`).optional(),
    })
    .optional(),
  local: localSettings.optional(),
});

export type Settings = z.infer<typeof settingsSchema>;

export type BudgetScope = NonNullable<NonNullable<Settings["budget"]>["scope"]>;

// 設定のファイルにキーが無いときにインフラの資源が使う値
export type InfraValues = {
  vpcCidr: string;
  maxAcu: number;
  budgetUsd: number;
  budgetScope: BudgetScope;
  opsEmails: readonly string[];
};

export const INFRA_DEFAULTS: Readonly<InfraValues> = Object.freeze({
  vpcCidr: "10.80.0.0/16",
  maxAcu: 2,
  budgetUsd: 30,
  budgetScope: "tags",
  opsEmails: Object.freeze([]),
});

// 既定を入れた値を返す。宛先の配列は写しにし、呼び手が変えても既定を変えない
export function infraValues(s: Settings): InfraValues {
  return {
    vpcCidr: s.network?.vpc_cidr ?? INFRA_DEFAULTS.vpcCidr,
    maxAcu: s.progress_db?.max_acu ?? INFRA_DEFAULTS.maxAcu,
    budgetUsd: s.budget?.monthly_usd ?? INFRA_DEFAULTS.budgetUsd,
    budgetScope: s.budget?.scope ?? INFRA_DEFAULTS.budgetScope,
    opsEmails: [...(s.ops?.notify_emails ?? INFRA_DEFAULTS.opsEmails)],
  };
}

// 手元のマシンの量の上限と最小の版。設置の設定の local に既定を入れた値
export type LocalValues = {
  maxStoredBytes: number;
  maxRequestsPerMinute: number;
  maxMachinesPerUser: number;
  minRuntimeVersion: string;
};

export function localValues(s: Settings): LocalValues {
  return {
    maxStoredBytes: s.local?.max_stored_mb_per_machine === undefined ? LOCAL_LIMIT_DEFAULTS.maxStoredBytes : s.local.max_stored_mb_per_machine * MB,
    maxRequestsPerMinute: s.local?.max_requests_per_minute ?? LOCAL_LIMIT_DEFAULTS.maxRequestsPerMinute,
    maxMachinesPerUser: s.local?.max_machines_per_user ?? LOCAL_LIMIT_DEFAULTS.maxMachinesPerUser,
    minRuntimeVersion: s.local?.min_runtime_version ?? ND_RUNTIME_MIN_VERSION,
  };
}

export type ParseSettingsResult = { ok: true; value: Settings } | { ok: false; issues: string[] };

function formatPath(path: readonly PropertyKey[]): string {
  return path.length === 0 ? "(最上位)" : path.map(String).join(".");
}

function hasKeyAt(raw: unknown, path: readonly PropertyKey[]): boolean {
  let cur: unknown = raw;
  for (const key of path) {
    if (cur === null || typeof cur !== "object" || !Object.hasOwn(cur, key)) return false;
    cur = (cur as Record<PropertyKey, unknown>)[key];
  }
  return true;
}

// zod の誤りを、人が読んで直せる 1 件 1 文字列（キーのパスを先頭に置く）へ写す
function describeIssue(raw: unknown, issue: z.core.$ZodIssue): string[] {
  if (issue.code === "unrecognized_keys") {
    return issue.keys.map((key) => `${formatPath([...issue.path, key])}: 知らないキー`);
  }
  if (issue.code === "invalid_type") {
    const where = formatPath(issue.path);
    if (issue.path.length > 0 && !hasKeyAt(raw, issue.path)) return [`${where}: 必須のキーが無い`];
    return [`${where}: 型が違う（${issue.expected} を求める）`];
  }
  return [`${formatPath(issue.path)}: ${issue.message}`];
}

export function parseSettings(raw: unknown): ParseSettingsResult {
  const result = settingsSchema.safeParse(raw);
  if (result.success) return { ok: true, value: result.data };
  return { ok: false, issues: result.error.issues.flatMap((issue) => describeIssue(raw, issue)) };
}
