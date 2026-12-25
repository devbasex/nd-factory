import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ND_RUNTIME_MIN_VERSION } from "../src/operations/machine-endpoint.ts";
import { INFRA_DEFAULTS, infraValues, LOCAL_LIMIT_DEFAULTS, localValues, parseSettings, type Settings } from "../src/settings.ts";

const example = JSON.parse(readFileSync(new URL("../../../infra/settings.example.json", import.meta.url), "utf8")) as unknown;
const schema = JSON.parse(readFileSync(new URL("../schema/settings.schema.json", import.meta.url), "utf8")) as {
  properties: { network: { properties: { vpc_cidr: { pattern: string } } } };
};
const schemaCidr = new RegExp(schema.properties.network.properties.vpc_cidr.pattern);

function base(): Record<string, unknown> {
  return { prefix: "acme", environment: "test", login: { google: {} } };
}

describe("parseSettings", () => {
  it("見本は形に合う", () => {
    const r = parseSettings(example);
    expect(r.ok).toBe(true);
  });

  it("パイプラインとクライアントの ID を含む全部のキーを受ける", () => {
    const r = parseSettings({
      ...base(),
      login: { google: { client_id: "example-client-id.apps.googleusercontent.com" } },
      pipeline: { repository: "example-org/example-app", branch: "main", notify_emails: ["ops@example.com"] },
    });
    expect(r).toEqual({
      ok: true,
      value: {
        prefix: "acme",
        environment: "test",
        login: { google: { client_id: "example-client-id.apps.googleusercontent.com" } },
        pipeline: { repository: "example-org/example-app", branch: "main", notify_emails: ["ops@example.com"] },
      },
    });
  });

  it.each(["abc", "a".repeat(20)])("prefix は 3 文字と 20 文字で通る（%s）", (prefix) => {
    expect(parseSettings({ ...base(), prefix }).ok).toBe(true);
  });

  it.each(["ab", "a".repeat(21), "Acme", "acme_x", "-acme", "acme-"])("prefix の形の誤りを 1 件にする（%s）", (prefix) => {
    const r = parseSettings({ ...base(), prefix });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.issues).toHaveLength(1);
      expect(r.issues[0]).toMatch(/^prefix: /);
    }
  });

  it("client_id が無くても通る", () => {
    expect(parseSettings(base()).ok).toBe(true);
  });

  it("aws で始まる prefix を 1 件の誤りにする", () => {
    const r = parseSettings({ ...base(), prefix: "awsome" });
    expect(r).toEqual({ ok: false, issues: [expect.stringMatching(/^prefix: .*aws/)] });
  });

  it("未知のキーを 1 件の誤りにする（入れ子の中も）", () => {
    expect(parseSettings({ ...base(), quota: 1 })).toEqual({ ok: false, issues: [expect.stringMatching(/^quota: 知らないキー/)] });
    expect(parseSettings({ ...base(), login: { google: {}, gitlab: {} } })).toEqual({
      ok: false,
      issues: [expect.stringMatching(/^login\.gitlab: 知らないキー/)],
    });
  });

  it("pipeline に repository が無いと 1 件の誤りにする", () => {
    const r = parseSettings({ ...base(), pipeline: { branch: "main" } });
    expect(r).toEqual({ ok: false, issues: [expect.stringMatching(/^pipeline\.repository: .*必須/)] });
  });

  it("足りないキーを 1 件 1 文字列で並べる", () => {
    const r = parseSettings({});
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.issues).toEqual([
        expect.stringMatching(/^prefix: /),
        expect.stringMatching(/^environment: /),
        expect.stringMatching(/^login: /),
      ]);
    }
  });

  it("environment の形を確かめる", () => {
    expect(parseSettings({ ...base(), environment: "t" }).ok).toBe(false);
    expect(parseSettings({ ...base(), environment: "test-1" }).ok).toBe(false);
    expect(parseSettings({ ...base(), environment: "abcdefghij" }).ok).toBe(true);
  });

  it("login.google が無いと誤りにする", () => {
    expect(parseSettings({ ...base(), login: {} })).toEqual({
      ok: false,
      issues: [expect.stringMatching(/^login\.google: /)],
    });
  });

  it("pipeline の repository の形と宛先のメールを確かめる", () => {
    expect(parseSettings({ ...base(), pipeline: { repository: "example-app", branch: "main" } }).ok).toBe(false);
    expect(
      parseSettings({ ...base(), pipeline: { repository: "example-org/example-app", branch: "main", notify_emails: ["x"] } }).ok,
    ).toBe(false);
  });

  it("確認のロールの発行者は末尾の / の無い https の URL、sub はチームとプロジェクトの ID の組に限る", () => {
    const ISSUER = "https://api.example.com/oidc/cloud";
    const UUID = "01890000-0000-7000-8000-000000000001";
    const SUBJECT = `team_${UUID}:prj_${UUID}`;
    const ok = (check_role: unknown) => parseSettings({ ...base(), pipeline: { repository: "example-org/example-app", branch: "main", check_role } }).ok;
    expect(ok({ issuer_url: ISSUER, subject: SUBJECT })).toBe(true);
    for (const issuer_url of ["http://api.example.com/oidc/cloud", `${ISSUER}/`, `${ISSUER}?a=1`]) expect(ok({ issuer_url, subject: SUBJECT })).toBe(false);
    for (const subject of ["*", `team_${UUID}:*`, `team_${UUID}`, `prj_${UUID}`]) expect(ok({ issuer_url: ISSUER, subject })).toBe(false);
    expect(ok({ issuer_url: ISSUER })).toBe(false);
  });

  it("セッションのイメージの置き場は ECR Public の public.ecr.aws/<登録の別名>/<名前> に限る（#1263）", () => {
    const ok = (session_image: unknown) => parseSettings({ ...base(), pipeline: { repository: "example-org/example-app", branch: "main", session_image } }).ok;
    expect(ok({ repository: "public.ecr.aws/example/nd-session" })).toBe(true);
    expect(ok({ repository: "public.ecr.aws/example/team/nd-session" })).toBe(true);
    for (const repository of ["public.ecr.aws/example", "ghcr.io/example/nd-session", "public.ecr.aws/example/nd-session:latest", "public.ecr.aws/Example/nd-session"]) expect(ok({ repository }), repository).toBe(false);
    expect(ok({})).toBe(false);
  });

  it("Docker Hub の認証情報は、秘密の名前だけを受け、ARN と値を受けない（#2217）", () => {
    const ok = (dockerhub_secret: unknown) => parseSettings({ ...base(), pipeline: { repository: "example-org/example-app", branch: "main", dockerhub_secret } }).ok;
    expect(ok(undefined)).toBe(true);
    expect(ok("example/dockerhub")).toBe(true);
    for (const name of ["", "arn:aws:secretsmanager:us-west-2:123456789012:secret:acme/test/progress-db-admin-AbCdEf", "example/*", "a".repeat(513), { username: "example", token: "example" }]) expect(ok(name), JSON.stringify(name)).toBe(false);
  });

  it("データを持つ資源を消す承認は、論理 ID・種類・UTC の期限の組だけを受ける（#1982）", () => {
    const ok = (approval: unknown) => parseSettings({ ...base(), pipeline: { repository: "example-org/example-app", branch: "main", approved_data_loss: [approval] } }).ok;
    const good = { id: "OldBucket", type: "AWS::S3::Bucket", until: "2026-01-31T00:00:00Z" };
    expect(ok(good)).toBe(true);
    for (const wrong of [{ id: "*" }, { type: "S3" }, { until: "2026-01-31" }, { until: undefined }]) expect(ok({ ...good, ...wrong }), JSON.stringify(wrong)).toBe(false);
  });

  it("オブジェクトでない入力を最上位の誤りにする", () => {
    expect(parseSettings([])).toEqual({ ok: false, issues: [expect.stringMatching(/^\(最上位\): /)] });
  });
});

describe("parseSettings の login.github", () => {
  const KEYS = { client_id: "example-github-client-id", signing_keys: ["k1"], active_signing_key: "k1" };
  const withGithub = (github: unknown) => ({ ...base(), login: { google: {}, github } });

  function issuesOf(github: unknown): string[] {
    const r = parseSettings(withGithub(github));
    return r.ok ? [] : r.issues;
  }

  it("3 つのキーがそろう設定を受け、値をそのまま返す", () => {
    expect(parseSettings(withGithub(KEYS))).toEqual({ ok: true, value: withGithub(KEYS) });
  });

  it("client_id をまだ書かない設定を受ける", () => {
    expect(issuesOf({ signing_keys: ["k1"], active_signing_key: "k1" })).toEqual([]);
  });

  it.each([
    ["枠が 2 つ", ["k1", "k2"], "k2"],
    ["枠の名前が 16 字", ["a".repeat(16)], "a".repeat(16)],
    ["枠の名前が 1 字", ["1"], "1"],
  ])("%sは通る", (_name, signing_keys, active_signing_key) => {
    expect(issuesOf({ ...KEYS, signing_keys, active_signing_key })).toEqual([]);
  });

  it.each([
    ["枠が 3 つ", ["k1", "k2", "k3"], "signing_keys"],
    ["同じ枠の名前", ["k1", "k1"], "signing_keys"],
    ["枠の名前が大文字", ["k1", "K2"], "signing_keys.1"],
    ["枠の名前が 17 字", ["k1", "a".repeat(17)], "signing_keys.1"],
    ["枠の名前が空", ["k1", ""], "signing_keys.1"],
    ["枠の名前に記号", ["k1", "k-2"], "signing_keys.1"],
  ])("%sを、そのキーの 1 件の誤りにする", (_name, signing_keys, key) => {
    const issues = issuesOf({ ...KEYS, signing_keys });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(new RegExp(`^login\\.github\\.${key.replace(".", "\\.")}: `));
  });

  it("枠が 0 個の設定を拒む", () => {
    expect(issuesOf({ ...KEYS, signing_keys: [] })).toContainEqual(expect.stringMatching(/^login\.github\.signing_keys: /));
  });

  it("active_signing_key が枠に無いと、そのキーの 1 件の誤りにする", () => {
    expect(issuesOf({ ...KEYS, active_signing_key: "k2" })).toEqual([
      "login.github.active_signing_key: signing_keys のどれかにする",
    ]);
  });

  it.each(["signing_keys", "active_signing_key"] as const)("client_id があっても %s が無いと、必須の誤りにする", (key) => {
    const { [key]: _dropped, ...rest } = KEYS;
    expect(issuesOf(rest)).toEqual([`login.github.${key}: 必須のキーが無い`]);
  });

  it("空の client_id と未知のキーを拒む", () => {
    expect(issuesOf({ ...KEYS, client_id: "" })).toEqual(["login.github.client_id: 空にできない"]);
    expect(issuesOf({ ...KEYS, client_secret: "x" })).toEqual(["login.github.client_secret: 知らないキー"]);
  });

  it("生成した JSON Schema は枠の数と名前の形を持つ", () => {
    const github = (
      JSON.parse(readFileSync(new URL("../schema/settings.schema.json", import.meta.url), "utf8")) as {
        properties: { login: { properties: { github: { required: string[]; properties: { signing_keys: unknown } } } } };
      }
    ).properties.login.properties.github;
    expect(github.required).toEqual(["signing_keys", "active_signing_key"]);
    expect(github.properties.signing_keys).toEqual({
      type: "array",
      minItems: 1,
      maxItems: 2,
      items: { type: "string", pattern: "^[a-z0-9]{1,16}$" },
    });
  });
});

describe("parseSettings の cloud_federation（#1018）", () => {
  const KEYS = { signing_keys: ["k1"], active_signing_key: "k1" };

  function issuesOf(cloud_federation: unknown): string[] {
    const r = parseSettings({ ...base(), cloud_federation });
    return r.ok ? [] : r.issues;
  }

  it("枠と使う枠がそろう設定を受け、値をそのまま返す。無い設定も受ける", () => {
    expect(parseSettings({ ...base(), cloud_federation: KEYS })).toEqual({ ok: true, value: { ...base(), cloud_federation: KEYS } });
    expect(parseSettings(base())).toEqual({ ok: true, value: base() });
  });

  it("枠が 2 つの差し替えの途中を受ける", () => {
    expect(issuesOf({ signing_keys: ["k1", "k2"], active_signing_key: "k2" })).toEqual([]);
  });

  it.each([
    ["枠が 3 つ", { ...KEYS, signing_keys: ["k1", "k2", "k3"] }, "signing_keys"],
    ["同じ枠の名前", { ...KEYS, signing_keys: ["k1", "k1"] }, "signing_keys"],
    ["枠の名前が大文字", { ...KEYS, signing_keys: ["k1", "K2"] }, "signing_keys.1"],
    ["使う枠が枠に無い", { ...KEYS, active_signing_key: "k2" }, "active_signing_key"],
  ])("%sを、login.github と同じ規則で 1 件の誤りにする", (_name, value, key) => {
    const issues = issuesOf(value);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(new RegExp(`^cloud_federation\\.${key.replace(".", "\\.")}: `));
  });

  it("必須のキーの欠けと、知らないキー（client_id など）を拒む", () => {
    expect(issuesOf({ signing_keys: ["k1"] })).toEqual(["cloud_federation.active_signing_key: 必須のキーが無い"]);
    expect(issuesOf({ ...KEYS, client_id: "x" })).toEqual(["cloud_federation.client_id: 知らないキー"]);
  });
});

describe("parseSettings の web_push（#286）", () => {
  const accepts = (web_push: unknown) => parseSettings({ ...base(), web_push }).ok;

  it("空（秘密鍵の器だけを作る段）と公開鍵を受け、形の違う鍵・秘密鍵・知らないキーを拒む", () => {
    const public_key = `B${"a".repeat(86)}`;
    expect(accepts({})).toBe(true);
    expect(accepts({ public_key })).toBe(true);
    for (const bad of [{ public_key: "a".repeat(43) }, { public_key: "" }, { public_key, private_key: "example" }]) expect(accepts(bad)).toBe(false);
  });
});

describe("parseSettings の domain（#693）", () => {
  const accepts = (domain: unknown) => parseSettings({ ...base(), domain }).ok;
  const DOMAIN = { name: "nd.example.com", hosted_zone_id: "Z0000000EXAMPLE" };

  it("ドメイン名とホストゾーンの ID を受け、無くても受ける", () => {
    expect(accepts(DOMAIN)).toBe(true);
    expect(parseSettings(base()).ok).toBe(true);
  });

  it("片方が無いもの・URL や大文字の名前・65 文字以上の名前・形の違う ID・知らないキーを拒む", () => {
    const long = `${"a".repeat(53)}.example.com`;
    expect(long.length).toBe(65);
    for (const bad of [
      { name: DOMAIN.name },
      { hosted_zone_id: DOMAIN.hosted_zone_id },
      { ...DOMAIN, name: "https://nd.example.com" },
      { ...DOMAIN, name: "ND.example.com" },
      { ...DOMAIN, name: "localhost" },
      { ...DOMAIN, name: long },
      { ...DOMAIN, hosted_zone_id: "/hostedzone/Z0000000EXAMPLE" },
      { ...DOMAIN, certificate_arn: "x" },
    ]) {
      expect(accepts(bad)).toBe(false);
    }
  });
});

describe("parseSettings の github_app", () => {
  const APP = { id: 12345, client_id: "example-github-app-client-id", slug: "example-app" };
  const issuesOf = (github_app: unknown): string[] => {
    const r = parseSettings({ ...base(), github_app });
    return r.ok ? [] : r.issues;
  };

  it("器だけを作る空の設定と、3 つの値がそろう app を受ける", () => {
    expect(issuesOf({})).toEqual([]);
    expect(issuesOf({ app: APP })).toEqual([]);
  });

  it.each(["id", "client_id", "slug"] as const)("app に %s が無いと、必須の誤りにする", (key) => {
    const { [key]: _dropped, ...rest } = APP;
    expect(issuesOf({ app: rest })).toEqual([`github_app.app.${key}: 必須のキーが無い`]);
  });

  it("秘密の値を書くキーと、URL の形の slug を拒む", () => {
    expect(issuesOf({ app: { ...APP, client_secret: "x" } })).toEqual(["github_app.app.client_secret: 知らないキー"]);
    expect(issuesOf({ app: { ...APP, slug: "https://github.com/apps/example-app" } })).toHaveLength(1);
  });
});

describe("parseSettings のインフラのキー", () => {
  function infra(): Record<string, unknown> {
    return {
      ...base(),
      network: { vpc_cidr: "10.80.0.0/16" },
      progress_db: { max_acu: 2 },
      budget: { monthly_usd: 30, scope: "tags" },
      ops: { notify_emails: ["ops@example.com"] },
    };
  }

  function issuesOf(raw: unknown): string[] {
    const r = parseSettings(raw);
    return r.ok ? [] : r.issues;
  }

  it("5 つのキーを持つ設定のファイルを受け、値をそのまま返す", () => {
    const r = parseSettings(infra());
    expect(r).toEqual({ ok: true, value: infra() });
  });

  it("5 つのキーを持たない設定のファイルと、空の入れ物を受ける", () => {
    expect(parseSettings(base()).ok).toBe(true);
    expect(parseSettings({ ...base(), network: {}, progress_db: {}, budget: {}, ops: {} }).ok).toBe(true);
  });

  it.each(["10.80.0.0/16", "172.16.0.0/20", "192.168.16.0/20"])("CIDR の接頭辞 16〜20 は通る（%s）", (vpc_cidr) => {
    expect(parseSettings({ ...base(), network: { vpc_cidr } }).ok).toBe(true);
  });

  it.each(["10.0.0.0/15", "10.80.0.0/21", "10.80.0.0", "10.80.0.256/16", "10.80.0.0/x", "fd00::/16", ""])(
    "CIDR の形と接頭辞の誤りを 1 件にする（%s）",
    (vpc_cidr) => {
      const issues = issuesOf({ ...base(), network: { vpc_cidr } });
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatch(/^network\.vpc_cidr: /);
    },
  );

  it("CIDR のホストの部分が 0 でないと誤りにする", () => {
    expect(issuesOf({ ...base(), network: { vpc_cidr: "10.80.1.0/16" } })).toEqual([
      expect.stringMatching(/^network\.vpc_cidr: /),
    ]);
    expect(parseSettings({ ...base(), network: { vpc_cidr: "10.80.16.0/20" } }).ok).toBe(true);
    expect(parseSettings({ ...base(), network: { vpc_cidr: "10.80.8.0/20" } }).ok).toBe(false);
  });

  it.each([
    "10.80.0.0/16",
    "10.80.128.0/17",
    "10.80.192.0/18",
    "10.80.224.0/19",
    "10.80.240.0/20",
    "10.80.1.0/16",
    "10.80.64.0/17",
    "10.80.32.0/18",
    "10.80.16.0/19",
    "10.80.8.0/20",
    "10.80.0.1/20",
    "10.80.0.0/21",
    "010.80.0.0/16",
  ])("生成した JSON Schema の pattern と parseSettings の判定がそろう（%s）", (vpc_cidr) => {
    expect(schemaCidr.test(vpc_cidr)).toBe(parseSettings({ ...base(), network: { vpc_cidr } }).ok);
  });

  it.each([1, 1.5, 16])("最大 ACU の 1〜16 の 0.5 刻みは通る（%s）", (max_acu) => {
    expect(parseSettings({ ...base(), progress_db: { max_acu } }).ok).toBe(true);
  });

  it.each([0.5, 16.5, 1.25, 0, -1])("最大 ACU の範囲と刻みの誤りを 1 件にする（%s）", (max_acu) => {
    const issues = issuesOf({ ...base(), progress_db: { max_acu } });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/^progress_db\.max_acu: /);
  });

  it("最大 ACU が数でないと型の誤りにする", () => {
    expect(issuesOf({ ...base(), progress_db: { max_acu: "2" } })).toEqual([
      expect.stringMatching(/^progress_db\.max_acu: 型が違う/),
    ]);
  });

  it.each([1, 30, 100_000])("予算の額の 1〜100,000 の整数は通る（%s）", (monthly_usd) => {
    expect(parseSettings({ ...base(), budget: { monthly_usd } }).ok).toBe(true);
  });

  it.each([0, 100_001, 1.5, -1])("予算の額の範囲と整数の誤りを 1 件にする（%s）", (monthly_usd) => {
    const issues = issuesOf({ ...base(), budget: { monthly_usd } });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/^budget\.monthly_usd: /);
  });

  it.each(["tags", "account"])("予算の範囲の %s は通る", (scope) => {
    expect(parseSettings({ ...base(), budget: { scope } }).ok).toBe(true);
  });

  it.each(["tag", "TAGS", ""])("予算の範囲の一覧に無い値を 1 件の誤りにする（%s）", (scope) => {
    expect(issuesOf({ ...base(), budget: { scope } })).toEqual([expect.stringMatching(/^budget\.scope: /)]);
  });

  it("運用の知らせの宛先は 0 件と 10 件で通り、11 件で落ちる", () => {
    const emails = (n: number) => Array.from({ length: n }, (_, i) => `ops${i}@example.com`);
    expect(parseSettings({ ...base(), ops: { notify_emails: [] } }).ok).toBe(true);
    expect(parseSettings({ ...base(), ops: { notify_emails: emails(10) } }).ok).toBe(true);
    expect(issuesOf({ ...base(), ops: { notify_emails: emails(11) } })).toEqual([
      expect.stringMatching(/^ops\.notify_emails: /),
    ]);
  });

  it("メールでない宛先を、その要素のパスの 1 件の誤りにする", () => {
    expect(issuesOf({ ...base(), ops: { notify_emails: ["ops@example.com", "ops"] } })).toEqual([
      expect.stringMatching(/^ops\.notify_emails\.1: メールの形でない/),
    ]);
  });

  it("入れ物の中の未知のキーを 1 件の誤りにする", () => {
    expect(issuesOf({ ...base(), network: { vpc_cidr: "10.80.0.0/16", subnet_mask: 24 } })).toEqual([
      "network.subnet_mask: 知らないキー",
    ]);
    expect(issuesOf({ ...base(), budget: { amount: 30 } })).toEqual(["budget.amount: 知らないキー"]);
    expect(issuesOf({ ...base(), ops: { notify: [] } })).toEqual(["ops.notify: 知らないキー"]);
  });

  it("#13 の読まないキーはまだ知らないキーにする", () => {
    expect(issuesOf({ ...base(), limits: { max_concurrent_lanes: 20 } })).toEqual([
      expect.stringMatching(/^limits: 知らないキー/),
    ]);
    expect(issuesOf({ ...base(), progress_db: { rotation_retry_limit: 3 } })).toEqual([
      "progress_db.rotation_retry_limit: 知らないキー",
    ]);
    expect(issuesOf({ ...base(), retention: { records_days: 365 } })).toEqual([
      expect.stringMatching(/^retention: 知らないキー/),
    ]);
  });
});

describe("infraValues", () => {
  function settingsOf(raw: unknown) {
    const r = parseSettings(raw);
    if (!r.ok) throw new Error(r.issues.join("\n"));
    return r.value;
  }

  it("キーの無い設定では既定を返す", () => {
    expect(infraValues(settingsOf(base()))).toEqual({
      vpcCidr: "10.80.0.0/16",
      maxAcu: 2,
      budgetUsd: 30,
      budgetScope: "tags",
      opsEmails: [],
    });
    expect(infraValues(settingsOf(base()))).toEqual(INFRA_DEFAULTS);
  });

  it("空の入れ物でも既定を返す", () => {
    expect(infraValues(settingsOf({ ...base(), network: {}, progress_db: {}, budget: {}, ops: {} }))).toEqual(INFRA_DEFAULTS);
  });

  it("書いたキーだけを設定の値にする", () => {
    const s = settingsOf({
      ...base(),
      network: { vpc_cidr: "172.16.0.0/20" },
      budget: { scope: "account" },
      ops: { notify_emails: ["ops@example.com"] },
    });
    expect(infraValues(s)).toEqual({
      vpcCidr: "172.16.0.0/20",
      maxAcu: 2,
      budgetUsd: 30,
      budgetScope: "account",
      opsEmails: ["ops@example.com"],
    });
  });

  it("返した宛先の配列を変えても既定は変わらない", () => {
    const v = infraValues(settingsOf(base()));
    expect(() => (v.opsEmails as string[]).push("ops@example.com")).not.toThrow();
    expect(INFRA_DEFAULTS.opsEmails).toEqual([]);
  });

  it("既定は設定のファイルの形に合う", () => {
    const r = parseSettings({
      ...base(),
      network: { vpc_cidr: INFRA_DEFAULTS.vpcCidr },
      progress_db: { max_acu: INFRA_DEFAULTS.maxAcu },
      budget: { monthly_usd: INFRA_DEFAULTS.budgetUsd, scope: INFRA_DEFAULTS.budgetScope },
      ops: { notify_emails: [...INFRA_DEFAULTS.opsEmails] },
    });
    expect(r.ok).toBe(true);
  });
});

describe("pipeline.branch の形", () => {
  const withBranch = (branch: string) => ({ ...base(), pipeline: { repository: "example-org/example-app", branch } });
  const schemaBranch = new RegExp(
    (
      JSON.parse(readFileSync(new URL("../schema/settings.schema.json", import.meta.url), "utf8")) as {
        properties: { pipeline: { properties: { branch: { pattern: string } } } };
      }
    ).properties.pipeline.properties.branch.pattern,
  );

  it.each(["main", "release/v1", "feature_x-1.2"])("受ける（%s）", (branch) => {
    expect(parseSettings(withBranch(branch)).ok).toBe(true);
    expect(schemaBranch.test(branch)).toBe(true);
  });

  it.each(["*", "a?b", "a[0]", "{a}", "!main", "a\\b", "my branch", ""])("拒む（%j）", (branch) => {
    const r = parseSettings(withBranch(branch));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues[0]).toMatch(/^pipeline\.branch: /);
    expect(schemaBranch.test(branch)).toBe(false);
  });
});

describe("local（手元のマシンの量の上限と最小の版）", () => {
  const values = (local?: unknown) => {
    const r = parseSettings({ ...base(), ...(local === undefined ? {} : { local }) });
    if (!r.ok) throw new Error(r.issues.join("\n"));
    return localValues(r.value as Settings);
  };

  it("local を省いた設定で既定が入る", () => {
    expect(values()).toEqual({
      maxStoredBytes: LOCAL_LIMIT_DEFAULTS.maxStoredBytes,
      maxRequestsPerMinute: 120,
      maxMachinesPerUser: 10,
      minRuntimeVersion: ND_RUNTIME_MIN_VERSION,
    });
    expect(LOCAL_LIMIT_DEFAULTS.maxStoredBytes).toBe(1_073_741_824);
  });

  it("範囲の両端が通り、値が入る", () => {
    expect(values({ max_stored_mb_per_machine: 1, max_requests_per_minute: 30, max_machines_per_user: 1 })).toMatchObject({ maxStoredBytes: 1_048_576, maxRequestsPerMinute: 30, maxMachinesPerUser: 1 });
    expect(values({ max_stored_mb_per_machine: 102_400, max_requests_per_minute: 6000, max_machines_per_user: 100 })).toMatchObject({
      maxStoredBytes: 102_400 * 1_048_576,
      maxRequestsPerMinute: 6000,
      maxMachinesPerUser: 100,
    });
    expect(values({ min_runtime_version: "99.0.1" }).minRuntimeVersion).toBe("99.0.1");
    expect(values({ min_runtime_version: ND_RUNTIME_MIN_VERSION }).minRuntimeVersion).toBe(ND_RUNTIME_MIN_VERSION);
  });

  it.each([
    [{ max_stored_mb_per_machine: 0 }],
    [{ max_stored_mb_per_machine: 102_401 }],
    [{ max_requests_per_minute: 29 }],
    [{ max_requests_per_minute: 6001 }],
    [{ max_machines_per_user: 0 }],
    [{ max_machines_per_user: 101 }],
    [{ max_machines_per_user: 1.5 }],
    [{ min_runtime_version: "1.0" }],
    [{ min_runtime_version: "0.0.1" }],
    [{ unknown_key: 1 }],
  ])("範囲の外・形の外・既定より低い最小の版は落ちる: %j", (local) => {
    expect(parseSettings({ ...base(), local }).ok).toBe(false);
  });
});
