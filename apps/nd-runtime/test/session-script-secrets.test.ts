import { execFile, spawnSync } from "node:child_process";
import { awsSsoConfig } from "@nd-factory/contracts/aws-sso";
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import type { CloudTokens } from "@nd-factory/contracts/machine-endpoint";
import { beforeEach, describe, expect, it } from "vitest";
import { SES } from "./fixtures/fake-docker.ts";
import { root, useSessionRoot } from "./fixtures/session-root.ts";
import { SCRIPT_TIMEOUT, spawned } from "./fixtures/session-script.ts";

useSessionRoot();

describe("session.sh", SCRIPT_TIMEOUT, () => {
  it("secrets・start: 標準入力の一覧を持ち主だけが読める所に置き、起動する Claude の環境変数だけに入れる。引数には載せない（#754）", async () => {
    const secrets = join(root, "secrets");
    await mkdir(secrets);
    const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
    const place = (given: unknown) =>
      new Promise((resolve) => {
        const child = execFile("bash", [script, "secrets"], { env: { PATH: env["PATH"] ?? "", ND_SECRETS: secrets } }, (error) => resolve(error === null ? 0 : error.code));
        child.stdin?.on("error", () => undefined); // 入力を読まずに終わった子の EPIPE は終了コードで見る
        child.stdin?.end(JSON.stringify(given));
      });
    await place([{ name: "ACME_OLD", kind: "file", value: "old" }]);
    // 引用符・改行・シェルの記号と、Bash では代入できない名前もそのまま渡す
    const value = `a'b"c $(id)\nd`;
    expect(await place([{ name: "ACME_TOKEN", kind: "env", value }, { name: "UID", kind: "env", value: "7" }, { name: "ACME_CONFIG", kind: "file", value: "x=1\n" }])).toBe(0);
    const file = join(secrets, "files.2", "ACME_CONFIG");
    expect([await readFile(file, "utf8"), (await stat(file)).mode & 0o777, (await stat(join(secrets, "secrets.json"))).mode & 0o777, (await stat(join(secrets, "env.sh"))).mode & 0o777]).toEqual(["x=1\n", 0o600, 0o600, 0o600]);
    expect(await readdir(join(secrets, "files.2"))).toEqual(["ACME_CONFIG"]);

    const { args, environment } = await spawned({ vars: { ND_SECRETS: secrets } });
    // UID は bash では代入できないので、起動した Claude の UID は本物のまま
    expect(environment).toMatchObject({ ACME_TOKEN: value, ACME_CONFIG: file });
    expect(environment["ACME_OLD"]).toBeUndefined();
    expect(args.join(" ")).not.toContain("$(id)");
  });

  describe("動いているセッションへ後から渡す: シェルが始まるたびに置き場の今の組を読む（#1440）", () => {
    const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
    const VALUE = "acme-later-value-1";
    const vars = () => ({ PATH: env["PATH"] ?? "", HOME: root, ND_SECRETS: join(root, "secrets"), ND_SECRETS_LOADER: join(root, "secrets-env.sh"), ND_BASHRC: join(root, "bash.bashrc") });
    const exec = async (file: string, args: readonly string[], { input = "", more = {} }: { input?: string; more?: Record<string, string> } = {}): Promise<{ code: number; stdout: string; stderr: string }> =>
      await new Promise((resolve) => {
        const child = execFile(file, args, { env: { ...vars(), ...more } }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), stdout, stderr }));
        child.stdin?.on("error", () => undefined); // 入力を読まずに終わった子の EPIPE は終了コードで見る
        child.stdin?.end(input);
      });
    const place = async (given: unknown): Promise<void> => expect((await exec("bash", [script, "secrets"], { input: JSON.stringify(given) })).code).toBe(0);
    const loader = () => join(root, "secrets-env.sh");

    beforeEach(async () => {
      await mkdir(join(root, "secrets"));
      expect((await exec("bash", [script, "secrets-entry"])).code).toBe(0);
    });

    it("secrets-entry: 読み込みのスクリプトと bashrc の 1 行に値を入れず、bashrc の頭に、2 回打っても 1 行だけ足す", async () => {
      await writeFile(join(root, "bash.bashrc"), '[ -z "$PS1" ] && return\n');
      expect((await exec("bash", [script, "secrets-entry"])).code).toBe(0);
      expect((await exec("bash", [script, "secrets-entry"])).code).toBe(0);
      const bashrc = (await readFile(join(root, "bash.bashrc"), "utf8")).split("\n");
      expect(bashrc.filter((line) => line.includes("nd-secrets"))).toHaveLength(1);
      expect([bashrc[0], bashrc[1]]).toEqual([expect.stringContaining(`. ${loader()}`), '[ -z "$PS1" ] && return']);
      await place([{ name: "ACME_TOKEN", kind: "env", value: VALUE }]);
      expect(await readFile(loader(), "utf8")).not.toContain(VALUE);
    });

    it("先に動いていたプロセスが後から起こす bash・その子の sh -c が、渡した後の値を読み、外した名前は消える", async () => {
      await place([{ name: "ACME_OLD", kind: "env", value: "acme-old-value" }]);
      // 先に動いていたプロセス（会話の Claude Code の代わり）。BASH_ENV だけを持ち、3 回 bash を起こす。2 回目の前に組を入れ替える
      await writeFile(join(root, "show.sh"), 'printf "%s|%s\\n" "${ACME_OLD-}" "${ACME_TOKEN-}"\n');
      await writeFile(join(root, "parent.sh"), `bash "$1/show.sh"\nbash ${script} secrets < "$1/next.json"\nbash -c 'bash "$1/show.sh"; sh -c "echo \\$ACME_TOKEN"' bash "$1"\n`);
      await writeFile(join(root, "next.json"), JSON.stringify([{ name: "ACME_TOKEN", kind: "env", value: VALUE }]));
      const { code, stdout } = await exec("bash", ["--norc", join(root, "parent.sh"), root], { more: { BASH_ENV: loader() } });
      expect(code).toBe(0);
      expect(stdout).toBe(`acme-old-value|\n|${VALUE}\n${VALUE}\n`);
    });

    it("64 件と 256 KiB を超える組も、次に打つコマンドが全部読み、消した 1 件だけが読めなくなる（#2413）", async () => {
      const all = Array.from({ length: 65 }, (_, k) => ({ name: `ACME_KEY_${k}`, kind: "env", value: `${k}-${"x".repeat(5_000)}` }));
      await place(all);
      const count = async () => (await exec("bash", ["--norc", "-c", "env | grep -c '^ACME_KEY_[0-9]*=[0-9]*-x*$'; printenv ACME_KEY_7 | cut -c1-3"], { more: { BASH_ENV: loader() } })).stdout;
      expect(await count()).toBe("65\n7-x\n");
      await place(all.filter(({ name }) => name !== "ACME_KEY_7"));
      expect(await count()).toBe("64\n");
    });

    it("開いたままの対話のシェルは、次のプロンプトから読む", async () => {
      await writeFile(join(root, "next.json"), JSON.stringify([{ name: "ACME_TOKEN", kind: "env", value: VALUE }]));
      const input = `echo "[\${ACME_TOKEN-}]"\nbash ${script} secrets < ${join(root, "next.json")}\necho "[\${ACME_TOKEN-}]"\nexit\n`;
      const { stdout } = await exec("bash", ["--rcfile", join(root, "bash.bashrc"), "-i"], { input });
      expect(stdout).toBe(`[]\n[${VALUE}]\n`);
    });

    it("標準入力がソケットの bash -c（BASH_ENV の代わりに bashrc を読む）も、bashrc の頭の 1 行で読む", async () => {
      await writeFile(join(root, "bash.bashrc"), '[ -z "$PS1" ] && return\n');
      expect((await exec("bash", [script, "secrets-entry"])).code).toBe(0);
      await place([{ name: "ACME_TOKEN", kind: "env", value: VALUE }]);
      expect((await exec("bash", ["--rcfile", join(root, "bash.bashrc"), "-c", 'echo "$ACME_TOKEN"'], { more: { BASH_ENV: loader() } })).stdout).toBe(`${VALUE}\n`);
    });

    it("新しいシェルが読む。set -eux の下でも止まらず、値を書き出さない", async () => {
      await place([{ name: "ACME_TOKEN", kind: "env", value: VALUE }, { name: "UID", kind: "env", value: "7" }]);
      const { code, stdout, stderr } = await exec("bash", ["--norc", "-eux", "-c", "printenv ACME_TOKEN"], { more: { BASH_ENV: loader() } });
      expect([code, stdout]).toEqual([0, `${VALUE}\n`]);
      expect(stderr).not.toContain(VALUE);
    });

    it("ファイルの型は置き場に現れて環境変数でパスが読め、前の組を読んでいる途中に入れ替えても壊れない", async () => {
      const before = "a".repeat(200_000);
      await place([{ name: "ACME_CONFIG", kind: "file", value: before }]);
      const first = (await exec("bash", ["--norc", "-c", 'printf %s "$ACME_CONFIG"'], { more: { BASH_ENV: loader() } })).stdout;
      expect(first).toBe(join(root, "secrets", "files.1", "ACME_CONFIG"));
      const reading = await open(first, "r");
      const head = Buffer.alloc(10);
      await reading.read(head, 0, 10, 0);
      await place([{ name: "ACME_CONFIG", kind: "file", value: "b=2\n" }]);
      // 読んでいる途中の手は前の中身を最後まで読め、前の組を読んだシェルのパスもまだ読める
      expect([head.toString(), await reading.readFile("utf8")]).toEqual(["a".repeat(10), before]);
      await reading.close();
      expect(await readFile(first, "utf8")).toBe(before);
      const second = (await exec("bash", ["--norc", "-c", 'cat "$ACME_CONFIG"'], { more: { BASH_ENV: loader() } })).stdout;
      expect(second).toBe("b=2\n");
      await place([]);
      expect((await readdir(join(root, "secrets"))).filter((name) => name.startsWith("files")).sort()).toEqual(["files.2", "files.3"]);
    });

    it("入れ直した値と消した値は、前の値を持つ親が次に起こすシェルに効く。gcloud の設定も今のファイルを指し、利用者が決めた設定は変えない（#2185）", async () => {
      const adc = (value: string) => ({ name: "GOOGLE_APPLICATION_CREDENTIALS", kind: "file", value });
      await place([{ name: "ACME_TOKEN", kind: "env", value: "acme-old-value" }, adc("old-adc")]);
      await writeFile(join(root, "changed.json"), JSON.stringify([{ name: "ACME_TOKEN", kind: "env", value: VALUE }, adc("new-adc")]));
      await writeFile(join(root, "show.sh"), 'printf "%s|%s|%s\\n" "${ACME_TOKEN-}" "$(cat "${GOOGLE_APPLICATION_CREDENTIALS:-/dev/null}")" "$([ -z "${CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE-}" ] || cat "$CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE")"\n');
      await writeFile(join(root, "parent.sh"), `bash "$1/show.sh"\nbash ${script} secrets < "$1/changed.json"\nbash "$1/show.sh"\necho '[]' | bash ${script} secrets\nbash "$1/show.sh"\n`);
      const shown = async (more: Record<string, string> = {}) => (await exec("bash", ["--norc", join(root, "parent.sh"), root], { more: { BASH_ENV: loader(), ...more } })).stdout;
      expect(await shown()).toBe(`acme-old-value|old-adc|old-adc\n${VALUE}|new-adc|new-adc\n||\n`);

      await writeFile(join(root, "own.json"), "own-adc");
      await place([{ name: "ACME_TOKEN", kind: "env", value: "acme-old-value" }, adc("old-adc")]);
      expect(await shown({ CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: join(root, "own.json") })).toBe(`acme-old-value|old-adc|own-adc\n${VALUE}|new-adc|own-adc\n||own-adc\n`);
    });

    it("claude の入口は、起動する Claude Code に BASH_ENV を渡す。利用者が渡した BASH_ENV は変えない", async () => {
      await mkdir(join(root, "bin"), { recursive: true });
      await writeFile(join(root, "claude-real"), '#!/bin/bash\nprintf "%s" "${BASH_ENV-}"\n', { mode: 0o755 });
      const claude = async (more: Record<string, string>) => (await exec("bash", [script, "claude", join(root, "bin", "claude"), "-p", "x"], { more: { ND_CLAUDE_REAL: join(root, "claude-real"), ND_WORK: root, ...more } })).stdout;
      expect(await claude({})).toBe(loader());
      expect(await claude({ BASH_ENV: join(root, "own.sh") })).toBe(join(root, "own.sh"));
    });
  });

  it("cloud・start: 証明を持ち主だけが読める置き場へ書き、CLI と SDK が読む環境変数を起動する Claude に渡す。空にしてもパスは残し、消すと渡さない（#1020）", async () => {
    const secrets = join(root, "secrets");
    await mkdir(secrets);
    const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
    const cloud = (how: string, given?: CloudTokens) =>
      new Promise((resolve) => {
        const child = execFile("bash", [script, "cloud", how], { env: { PATH: env["PATH"] ?? "", ND_SECRETS: secrets } }, (error) => resolve(error === null ? 0 : error.code));
        child.stdin?.on("error", () => undefined); // 入力を読まずに終わった子の EPIPE は終了コードで見る
        child.stdin?.end(given === undefined ? "" : JSON.stringify(given));
      });
    const dir = join(secrets, "cloud");
    const given: CloudTokens = {
      expires_at: "2026-12-17T01:00:00.000Z",
      aws: { token: "acme-aws-token", role_arn: "arn:aws:iam::123456789012:role/acme-deploy", session_name: SES },
      gcp: { token: "acme-gcp-token", credentials: '{"type":"external_account"}' },
    };
    expect(await cloud("write", given)).toBe(0);
    expect([await readFile(join(dir, "aws-token"), "utf8"), await readFile(join(dir, "gcp-token"), "utf8"), await readFile(join(dir, "gcp-credentials.json"), "utf8"), (await stat(join(dir, "aws-token"))).mode & 0o777]).toEqual(["acme-aws-token", "acme-gcp-token", '{"type":"external_account"}', 0o600]);
    // 同じ名前のシークレットを優先する
    await new Promise((resolve) => {
      const child = execFile("bash", [script, "secrets"], { env: { PATH: env["PATH"] ?? "", ND_SECRETS: secrets } }, resolve);
      child.stdin?.on("error", () => undefined); // 入力を読まずに終わった子の EPIPE は終了コードで見る
      child.stdin?.end(JSON.stringify([{ name: "AWS_ROLE_SESSION_NAME", kind: "env", value: "acme-own" }]));
    });
    const { environment } = await spawned({ vars: { ND_SECRETS: secrets } });
    expect(environment).toMatchObject({
      AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/acme-deploy",
      AWS_WEB_IDENTITY_TOKEN_FILE: join(dir, "aws-token"),
      AWS_ROLE_SESSION_NAME: "acme-own",
      GOOGLE_APPLICATION_CREDENTIALS: join(dir, "gcp-credentials.json"),
      CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: join(dir, "gcp-credentials.json"),
    });

    expect(await cloud("empty")).toBe(0);
    expect([await readFile(join(dir, "aws-token"), "utf8"), await readFile(join(dir, "gcp-token"), "utf8"), JSON.parse(await readFile(join(dir, "env.json"), "utf8"))]).toEqual(["", "", expect.objectContaining({ AWS_WEB_IDENTITY_TOKEN_FILE: join(dir, "aws-token") })]);
    expect(await cloud("remove")).toBe(0);
    expect((await readdir(secrets)).sort()).toEqual(["env.sh", "files.1", "revision", "secrets.json"]);
  });

  describe("AWS のログインの案内とプロファイル（#872・#2452）", () => {
    const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
    const SSO = awsSsoConfig({ start_url: "https://acme.awsapps.com/start", region: "us-west-2" });
    const OLD = "[default]\nregion = us-west-2\n[profile acme]\nsso_session = acme\n[sso-session acme]\nsso_region = us-west-2\n";
    const PROFILE = "ReadOnly-123456789012";
    const CHOICE = ["--sso-session", "nd-factory", "--account", "123456789012", "--role", "ReadOnly"];
    const secrets = () => join(root, "secrets");
    const session = (args: readonly string[], input = "") => spawnSync("bash", [script, ...args], { encoding: "utf8", input, env: { PATH: env["PATH"] ?? "", HOME: root, ND_WORK: root, ND_SECRETS: secrets() } });
    const place = (config: string) => expect(session(["secrets"], JSON.stringify([{ name: "AWS_CONFIG_FILE", kind: "file", value: config }])).status).toBe(0);
    const add = (...args: string[]) => session(["aws-profile", ...args]);
    const configOf = async (revision: number) => await readFile(join(secrets(), `files.${revision}`, "AWS_CONFIG_FILE"), "utf8");
    const guide = async () => {
      await mkdir(join(root, "cli"), { recursive: true });
      await writeFile(join(root, "cli", "aws"), "#!/bin/sh\n", { mode: 0o755 });
      const { args } = await spawned({ path: join(root, "cli"), vars: { ND_SECRETS: secrets() } });
      return args[args.indexOf("--append-system-prompt") + 1] ?? "";
    };

    beforeEach(async () => {
      await mkdir(secrets());
      await mkdir(join(root, ".nd"), { recursive: true });
    });

    it.each([
      ["設定が渡っていない", null],
      ["プロファイルのある古い設定", OLD],
      ["[default] だけの古い設定", "[default]\nsso_start_url = https://acme.awsapps.com/start\n"],
    ])("start: %s なら、--profile の形を案内する", async (_name, config) => {
      if (config !== null) place(config);
      const text = await guide();
      expect(text).toMatch(/aws sso login --use-device-code --profile .*URL とコード/);
      expect(text).not.toContain("--sso-session");
    });

    it.each([
      ["acme.dev", '[sso-session "acme.dev"]\r\nsso_region = us-west-2\r\n'],
    ])("start: プロファイルが無ければ、設定から読んだ名前 %s でログインし、アカウントとロールを選んで足す流れを案内する", async (name, config) => {
      place(config);
      const text = await guide();
      for (const part of [`aws sso login --use-device-code --sso-session ${name} `, "aws sso list-accounts", "aws sso list-account-roles", "1 つだけならそのまま使う。2 つ以上なら、名前を会話に出して利用者に選んでもらう", `nd-aws-profile --sso-session ${name} `]) expect(text).toContain(part);
      expect(text).not.toContain("--use-device-code --profile");
    });

    it("start: コマンドでプロファイルを足した後も、ほかのアカウントを足せるよう --sso-session の形を案内する", async () => {
      place(SSO);
      expect(add(...CHOICE).status).toBe(0);
      expect(await guide()).toContain("aws sso login --use-device-code --sso-session nd-factory ");
    });

    it("aws-profile: 選んだものを設定の後ろに足す。2 回足しても 1 つのままで、登録した値は変えない", async () => {
      place(SSO);
      const registered = await readFile(join(secrets(), "secrets.json"), "utf8");
      const added = add(...CHOICE);
      expect([added.status, added.stdout]).toEqual([0, expect.stringContaining(`--profile ${PROFILE}`)]);
      const once = await configOf(1);
      expect(once).toBe(`${SSO}# nd-aws-profile\n[profile ${PROFILE}]\nsso_session = nd-factory\nsso_account_id = 123456789012\nsso_role_name = ReadOnly\n`);
      expect(add(...CHOICE).status).toBe(0);
      expect(await configOf(1)).toBe(once);
      expect(await readFile(join(secrets(), "secrets.json"), "utf8")).toBe(registered);
    });

    it("aws-profile: 同じアカウントとロールでリージョンを変えれば置き換え、別のロールなら並べる", async () => {
      place(SSO);
      for (const args of [CHOICE, [...CHOICE, "--region", "us-west-2"], [...CHOICE.slice(0, -1), "Admin"]]) expect(add(...args).status).toBe(0);
      const config = await configOf(1);
      expect(config.match(/^\[profile .*$/gm)).toEqual([`[profile ${PROFILE}]`, "[profile Admin-123456789012]"]);
      expect(config.match(/^region = .*$/gm)).toEqual(["region = us-west-2"]);
    });

    it("secrets: 届き直しても、止めて置き場が消えても、足したプロファイルが残る", async () => {
      place(SSO);
      expect(add(...CHOICE).status).toBe(0);
      const added = await configOf(1);
      place(SSO);
      expect(await configOf(2)).toBe(added);
      await rm(secrets(), { recursive: true });
      await mkdir(secrets());
      place(SSO);
      expect(await configOf(1)).toBe(added);
    });

    it.each([
      ["元の [sso-session] が無い", OLD],
      ["同じ名前のプロファイルがある", `${SSO}[profile ${PROFILE}]\nregion = us-west-2\n`],
    ])("secrets: 届き直した設定に%sなら、足さずに登録した値のまま置く", async (_name, config) => {
      place(SSO);
      expect(add(...CHOICE).status).toBe(0);
      place(config);
      expect(await configOf(2)).toBe(config);
    });

    it("secrets: 控えが壊れていても、登録した値を置く", async () => {
      await writeFile(join(root, ".nd", "aws-profiles.json"), '[{"account":1},');
      place(SSO);
      expect(await configOf(1)).toBe(SSO);
    });

    it("aws-profile: 形の違う引数・設定に無い sso-session・設定の無いセッションは断り、設定を変えない", async () => {
      expect([add(...CHOICE).status, add(...CHOICE).stderr]).toEqual([1, expect.stringContaining("渡されていません")]);
      place(SSO);
      expect(add(...CHOICE.slice(0, -1), "x]\n[default").status).toBe(2);
      expect(add("--sso-session", "other", ...CHOICE.slice(2)).status).toBe(1);
      expect(await configOf(1)).toBe(SSO);
    });
  });
});
