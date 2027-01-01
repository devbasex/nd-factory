import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SECRET_VALUE_MAX_BYTES } from "@nd-factory/contracts/rows/secrets";
import { SECRET_CANDIDATES_MAX } from "@nd-factory/contracts/secret-sources";
import { scanSecretCandidates } from "../src/secret-scan.ts";

// PC の認証情報の候補を、決めた場所だけから探す（docs/nd-factory/secret-transfer.md の「見つける場所」「推す扱い」、T1・T4・T5）。
// 作り物のホームに作り物の値を置き、候補に名前・種類・場所・推す扱いが出て、値はどこにも出ないことを見る

/** 候補のどこかに出てはいけない、作り物の値 */
const VALUES = ["acme-openai-value-0001", "acme-npm-value-0002", "acme-sso-start-0003", "acme-ssh-body-0004", "acme-adc-refresh-0005", "acme-gh-value-0006", "acme-home-secret-0007"];

let home: string;
const put = async (path: string, body: string): Promise<void> => {
  await mkdir(dirname(join(home, path)), { recursive: true });
  await writeFile(join(home, path), body);
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "nd-runtime-secret-scan-"));
  await put(".zshrc", [`export OPENAI_API_KEY=${VALUES[0]}`, `export ACME_TOKEN="$(op read op://acme/token)"`, "export PATH=/opt/acme/bin:$PATH", "export EDITOR=vim", `export GH_TOKEN=${VALUES[5]}`, "export AWS_SECRET_ACCESS_KEY=x", "export acme_lower=1", "alias ll='ls -l'"].join("\n"));
  await put(".bashrc", `export OPENAI_API_KEY=other\nexport ACME_NAME=acme\n`);
  await put(".config/fish/config.fish", `set -gx NPM_TOKEN ${VALUES[1]}\nset -l LOCAL_ONLY 1\n`);
  await put(".aws/config", `[profile acme]\nsso_start_url = https://${VALUES[2]}.example.com\nsso_region = us-west-2\n`);
  await put(".aws/credentials", "[default]\naws_access_key_id = x\naws_secret_access_key = y\n");
  await put(".aws/sso/cache/acme.json", "{}");
  await put(".config/gcloud/application_default_credentials.json", JSON.stringify({ type: "authorized_user", refresh_token: VALUES[4] }));
  await put(".npmrc", `//registry.example.com/:_authToken=${VALUES[1]}\n`);
  await put(".kube/config", "x".repeat(SECRET_VALUE_MAX_BYTES + 1));
  await put(".docker/config.json", JSON.stringify({ credsStore: "desktop" }));
  await put(".ssh/id_acme", `${VALUES[3]}\n`);
  await put(".ssh/id_acme.pub", "ssh-ed25519 AAAA acme");
  await put(".ssh/known_hosts", "example.com ssh-ed25519 AAAA");
  await put(".config/gh/hosts.yml", `github.com:\n  oauth_token: ${VALUES[5]}\n`);
  // 一覧の外の場所。候補に出ない
  await put(".acme-secrets", `export HIDDEN_TOKEN=${VALUES[6]}\n`);
  await put("work/.env", `HIDDEN_KEY=${VALUES[6]}\n`);
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("scanSecretCandidates", () => {
  it("候補には名前・種類・場所・大きさ・推す扱いだけが出て、作り物の値はどこにも出ない", async () => {
    const { candidates } = await scanSecretCandidates(home);
    const shown = JSON.stringify(candidates);
    for (const value of VALUES) expect(shown).not.toContain(value);
    expect(candidates.find((c) => c.name === "OPENAI_API_KEY")).toEqual({ name: "OPENAI_API_KEY", kind: "env", location: "~/.zshrc", bytes: null, advice: "copy", reason: "known_tool", tool: "openai", delivery: "always", selected: true });
  });

  it("環境変数は、ツールの名前と秘密らしい語尾を「写す」、PC だけの設定を「要らない」、断る名前を「写せない」にする。同じ名前は先に見つけた場所の 1 件", async () => {
    const env = Object.fromEntries((await scanSecretCandidates(home)).candidates.filter((c) => c.kind === "env").map((c) => [c.name, [c.location, c.advice, c.reason, c.selected]]));
    expect(env).toEqual({
      OPENAI_API_KEY: ["~/.zshrc", "copy", "known_tool", true],
      ACME_TOKEN: ["~/.zshrc", "copy", "secret_suffix", true],
      PATH: ["~/.zshrc", "unneeded", "local_setting", false],
      EDITOR: ["~/.zshrc", "unneeded", "local_setting", false],
      GH_TOKEN: ["~/.zshrc", "refused", "name_not_allowed", false],
      AWS_SECRET_ACCESS_KEY: ["~/.zshrc", "refused", "cloud_key_not_allowed", false],
      ACME_NAME: ["~/.bashrc", "unneeded", "not_secret_like", false],
      NPM_TOKEN: ["~/.config/fish/config.fish", "copy", "known_tool", true],
    });
  });

  it("ファイルは場所ごとに推す扱いを決め、上限を超えるもの・長く使えるキー・OS の保管庫・NDF の認証は「写せない」、ログインの状態は「セッションでログインする」にする", async () => {
    const files = (await scanSecretCandidates(home)).candidates.filter((c) => c.kind === "file").map(({ name, location, advice, reason, tool, selected }) => ({ name, location, advice, reason, tool, selected }));
    expect(files).toEqual([
      { name: "AWS_CONFIG_FILE", location: "~/.aws/config", advice: "copy", reason: "config_file", tool: "aws_sso", selected: true },
      { name: null, location: "~/.aws/credentials", advice: "refused", reason: "cloud_key_not_allowed", tool: "aws_access_key", selected: false },
      { name: null, location: "~/.aws/sso/cache", advice: "login", reason: "session_login", tool: "aws_sso", selected: false },
      { name: "GOOGLE_APPLICATION_CREDENTIALS", location: "~/.config/gcloud/application_default_credentials.json", advice: "copy", reason: "config_file", tool: "gcp_adc", selected: true },
      { name: "NPM_CONFIG_USERCONFIG", location: "~/.npmrc", advice: "copy", reason: "config_file", tool: "npmrc", selected: true },
      { name: "KUBECONFIG", location: "~/.kube/config", advice: "refused", reason: "value_too_long", tool: "kubernetes", selected: false },
      { name: null, location: "~/.docker/config.json", advice: "refused", reason: "os_keychain", tool: null, selected: false },
      { name: "SSH_PRIVATE_KEY_FILE", location: "~/.ssh/id_acme", advice: "copy", reason: "ssh_key", tool: "ssh", selected: false },
      { name: null, location: "~/.config/gh", advice: "refused", reason: "ndf_auth", tool: "github", selected: false },
    ]);
  });

  it("サービスアカウントのキーの ADC と、キーを書いた AWS の設定は「写せない」", async () => {
    await put(".config/gcloud/application_default_credentials.json", JSON.stringify({ type: "service_account", private_key: "acme" }));
    await put(".aws/config", "[default]\naws_secret_access_key = acme\n");
    const reasons = Object.fromEntries((await scanSecretCandidates(home)).candidates.map((c) => [c.location, c.reason]));
    expect(reasons["~/.config/gcloud/application_default_credentials.json"]).toBe("cloud_key_not_allowed");
    expect(reasons["~/.aws/config"]).toBe("cloud_key_not_allowed");
  });

  it("一覧の外の場所は候補に出ず、何も無いホームでは候補が空", async () => {
    const locations = (await scanSecretCandidates(home)).candidates.map((c) => c.location);
    expect(locations.filter((l) => l.includes("acme-secrets") || l.includes("work/"))).toEqual([]);
    const empty = await mkdtemp(join(tmpdir(), "nd-runtime-secret-scan-empty-"));
    try {
      expect(await scanSecretCandidates(empty)).toEqual({ candidates: [] });
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it.each([
    ["上限ちょうどなら、残りの数を付けない", 0],
    ["上限を超えたら、載せなかった数を付ける", 3],
  ])("%s", async (_name, over) => {
    const many = await mkdtemp(join(tmpdir(), "nd-runtime-secret-many-"));
    try {
      await writeFile(join(many, ".zshrc"), Array.from({ length: SECRET_CANDIDATES_MAX + over }, (_, i) => `export ACME_${i}_TOKEN=x`).join("\n"));
      const { candidates, candidates_rest } = await scanSecretCandidates(many);
      expect([candidates.length, candidates_rest]).toEqual([SECRET_CANDIDATES_MAX, over === 0 ? undefined : over]);
    } finally {
      await rm(many, { recursive: true, force: true });
    }
  });
});
