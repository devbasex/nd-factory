import { execFile, spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cliFailuresOf } from "../src/session-containers.ts";
import { root, useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

// AI の CLI を最新にする手順（session/clis.sh）を、配布元の代わりに手元のファイルを返す curl と、置き場を一時のディレクトリへ替えて打つ
describe("clis.sh（#1363）", () => {
  const CLIS = fileURLToPath(new URL("../session/clis.sh", import.meta.url));
  /** 置き場に、指定の版を出すだけの CLI を置く */
  const tool = async (path: string, output: string): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `#!/bin/sh\necho '${output}'\n`, { mode: 0o755 });
  };
  /** 届かない配布元の curl（呼ばれたら印を残す）と npm を置き、前の版の CLI を置く */
  const setup = async () => {
    const fake = join(root, "fake");
    const bin = join(root, "bin");
    await mkdir(fake, { recursive: true });
    await writeFile(join(fake, "curl"), `#!/bin/sh\necho "$*" >> "${join(root, "fetched")}"\nexit 22\n`, { mode: 0o755 });
    await writeFile(join(fake, "npm"), "#!/bin/sh\necho 'npm error network' >&2\nexit 1\n", { mode: 0o755 });
    await tool(join(root, "lib", "claude"), "2.1.346 (Claude Code)");
    await tool(join(bin, "codex"), "codex-cli 0.1.0");
    await tool(join(bin, "kiro-cli"), "kiro-cli 1.0.0");
    return { bin };
  };
  const clis = async (bin: string): Promise<{ code: number; stderr: string }> =>
    await new Promise((resolve) =>
      execFile("bash", [CLIS], { env: { PATH: `${bin}:${join(root, "fake")}:${env["PATH"] ?? ""}`, ND_CLAUDE_BIN: join(root, "lib", "claude"), ND_BIN_DIR: bin } }, (error, _stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), stderr })),
    );
  const version = (path: string): string => spawnSync(path, ["--version"], { encoding: "utf8" }).stdout.trim();

  it("配布元に届かなければ、どの CLI も前の版のまま残し、最新にできなかった CLI の名前を出して 1 で終わる", async () => {
    const { bin } = await setup();
    const result = await clis(bin);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("用意できなかった CLI: claude codex\n");
    expect([version(join(root, "lib", "claude")), version(join(bin, "codex"))]).toEqual(["2.1.346 (Claude Code)", "codex-cli 0.1.0"]);
  });

  it("セッションの開始と再開で、Kiro を取りに行かない（#1442。初めて使うときに入口が入れる）", async () => {
    const { bin } = await setup();
    await clis(bin);
    expect(await readFile(join(root, "fetched"), "utf8")).not.toContain("kiro");
    expect(version(join(bin, "kiro-cli"))).toBe("kiro-cli 1.0.0");
  });

  it("版と要約値を書かない（Claude Code の署名の鍵のフィンガープリントだけを持つ）", async () => {
    const text = await readFile(CLIS, "utf8");
    expect(text).not.toMatch(/[0-9a-f]{64}|\d+\.\d+\.\d+/);
    expect(text).toMatch(/^CLAUDE_SIGNER=[0-9A-F]{40}$/m);
    expect(text).toMatch(/^AWS_SIGNER=[0-9A-F]{40}$/m);
  });
});

// クラウドの CLI（aws・gcloud）を、動いているコンテナへ入れる手順（session/clis.sh の引数 aws・gcloud。#1440）。
// 配布元の代わりに、URL ごとに置いた作り物の配布物を返す curl を使う。gcloud の要約値は本物の md5sum で照合する。
// aws の署名は、鍵を作る gpg がここに無いので、gpgv を、決めたフィンガープリントの署名と答える作り物に替える（照合の結果を読む所と、鍵が違えば置かない所を確かめる）
describe("clis.sh のクラウドの CLI（#1440）", () => {
  const CLIS = fileURLToPath(new URL("../session/clis.sh", import.meta.url));
  const AWS_SIGNER = "FB5DB77FD5C118B80511ADA8A6310ACC4672475C";
  const AWS_VERSION = "2.44.5";
  const GCLOUD_VERSION = "596.0.1";
  const GCLOUD_TAR = `https://storage.googleapis.com/cloud-sdk-release/google-cloud-cli-${GCLOUD_VERSION}-linux-x86_64.tar.gz`;
  const key = (url: string): string => url.replace(/[^A-Za-z0-9]/g, "_");
  const serve = async (url: string, body: string | Buffer): Promise<void> => await writeFile(join(root, "serve", key(url)), body);
  const script = (path: string, body: string): Promise<void> => writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });

  /** 作り物の配布物を置く。aws は zip、gcloud は tar.gz で、どちらも --version に答える */
  const setup = async ({ signer = AWS_SIGNER, md5 }: { signer?: string; md5?: string } = {}) => {
    const fake = join(root, "fake");
    const build = join(root, "build");
    await Promise.all([fake, build, join(root, "serve")].map(async (dir) => await mkdir(dir, { recursive: true })));
    await script(join(fake, "curl"), `out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift 2 ;; --retry|--connect-timeout|--max-time) shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac; done
echo "$url" >> "${join(root, "fetched")}"
case "$url" in \${ND_TEST_REFUSED:-none}) exit 28 ;; esac
f="${join(root, "serve")}/$(printf %s "$url" | tr -c 'A-Za-z0-9' '_')"
[ -f "$f" ] || exit 22
if [ -n "$out" ]; then cp "$f" "$out"; else cat "$f"; fi`);
    await script(join(fake, "uname"), "echo x86_64");
    await script(join(fake, "gpgv"), `echo "[GNUPG:] VALIDSIG 0000 2026-12-19 0 4 0 1 10 00 ${signer}"`);

    const awsDist = join(build, "aws", "dist");
    await mkdir(awsDist, { recursive: true });
    await script(join(awsDist, "aws"), "echo 'aws-cli/2.44.5 Python/3.13 Linux/6 exe/x86_64'");
    const zipped = spawnSync("python3", ["-I", "-c", "import sys,zipfile,os\nwith zipfile.ZipFile(sys.argv[1],'w') as z:\n  i=zipfile.ZipInfo('aws/dist/aws'); i.external_attr=0o755<<16; z.writestr(i, open(sys.argv[2],'rb').read())", join(root, "aws.zip"), join(awsDist, "aws")]);
    expect(zipped.status).toBe(0);
    // 版の一覧には、まだ配布物の無い新しい版が先に載る
    await serve("https://raw.githubusercontent.com/aws/aws-cli/v2/CHANGELOG.rst", `=========\nCHANGELOG\n=========\n\n2.44.6\n======\n\n* 見本\n\n${AWS_VERSION}\n======\n`);
    const zip = `https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${AWS_VERSION}.zip`;
    await serve(zip, await readFile(join(root, "aws.zip")));
    await serve(`${zip}.sig`, "signature");
    await serve(`https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x${AWS_SIGNER}`, "-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nAAAA\n=AAAA\n-----END PGP PUBLIC KEY BLOCK-----\n");

    const sdk = join(build, "google-cloud-sdk", "bin");
    await mkdir(sdk, { recursive: true });
    await script(join(sdk, "gcloud"), `here=$(cd "$(dirname "$0")/.." && pwd)
case "$1" in config) echo "$*" > "$here/properties" ;; *) echo "Google Cloud SDK ${GCLOUD_VERSION}" ;; esac`);
    for (const tool of ["gsutil", "bq"]) await script(join(sdk, tool), `echo ${tool}`);
    expect(spawnSync("tar", ["-czf", join(root, "gcloud.tar.gz"), "-C", build, "google-cloud-sdk"]).status).toBe(0);
    const tar = await readFile(join(root, "gcloud.tar.gz"));
    await serve("https://dl.google.com/dl/cloudsdk/channels/rapid/components-2.json", JSON.stringify({ version: GCLOUD_VERSION }));
    const sum = md5 ?? spawnSync("md5sum", [join(root, "gcloud.tar.gz")], { encoding: "utf8" }).stdout.slice(0, 32);
    await serve(`https://storage.googleapis.com/storage/v1/b/cloud-sdk-release/o/google-cloud-cli-${GCLOUD_VERSION}-linux-x86_64.tar.gz`, JSON.stringify({ md5Hash: Buffer.from(sum, "hex").toString("base64") }));
    await serve(GCLOUD_TAR, tar);
  };
  const bin = (): string => join(root, "bin");
  const opt = (): string => join(root, "opt");
  /** refused は、終了コード 28 で断る URL の形（sh の case の型） */
  const clisRefusing = async (refused: string, ...names: string[]): Promise<{ code: number; stderr: string }> =>
    await new Promise((resolve) =>
      execFile("bash", [CLIS, ...names], { env: { ND_TEST_REFUSED: refused, PATH: `${bin()}:${join(root, "fake")}:${env["PATH"] ?? ""}`, ND_BIN_DIR: bin(), ND_OPT_DIR: opt() } }, (error, _stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), stderr })),
    );
  const clis = async (...names: string[]): Promise<{ code: number; stderr: string }> => await clisRefusing("none", ...names);
  const run = (name: string): string => spawnSync(join(bin(), name), ["--version"], { encoding: "utf8" }).stdout.trim();
  const fetched = async (): Promise<string> => await readFile(join(root, "fetched"), "utf8").catch(() => "");

  it("aws は、配布物の署名を AWS CLI の鍵のフィンガープリントで照合してから /opt に置き、PATH の入口から使える", async () => {
    await setup();
    expect(await clis("aws")).toEqual({ code: 0, stderr: "" });
    expect(run("aws")).toMatch(/^aws-cli\/2\./);
    expect(await realpath(join(bin(), "aws"))).toBe(join(await realpath(opt()), "aws-cli", "aws"));
    expect(await fetched()).toMatch(/awscli-exe-linux-x86_64-2\.44\.5\.zip\.sig[\s\S]*keyserver/);
  });

  it("aws は、版の付いた URL から同じ版の配布物と署名を取る。一覧の最新の版にまだ署名が無ければ、1 つ前の版を使う（#3537）", async () => {
    await setup();
    expect((await clis("aws")).code).toBe(0);
    expect((await fetched()).split("\n").filter((url) => url.includes("awscli-exe"))).toEqual(["2.44.6.zip.sig", "2.44.5.zip.sig", "2.44.5.zip"].map((file) => `https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${file}`));
  });

  // 段の名前は contracts の cliStep。取得の失敗は curl の終了コード（ここでは 28）、ほかはその段で打ったものの終了コードになる
  const broken = (path: string, code: number) => async (): Promise<void> => await script(join(root, path), `exit ${code}`);
  const none = async (): Promise<void> => {};
  /** 起動しない CLI を、本物の形の配布物に入れる */
  const brokenLaunch = (cli: "aws" | "gcloud") => async (): Promise<void> => {
    if (cli === "aws") {
      await script(join(root, "fake", "unzip"), 'mkdir -p "$4/aws/dist" && printf "#!/bin/sh\\nexit 126\\n" > "$4/aws/dist/aws" && chmod 755 "$4/aws/dist/aws"');
      return;
    }
    await script(join(root, "fake", "tar"), 'mkdir -p "$4/google-cloud-sdk/bin" && printf "#!/bin/sh\\n[ \\$1 = config ] || exit 126\\n" > "$4/google-cloud-sdk/bin/gcloud" && chmod 755 "$4/google-cloud-sdk/bin/gcloud"');
  };
  it.each([
    ["aws", "version_lookup", 28, "*CHANGELOG*", none],
    ["aws", "signature_download", 28, "*.zip.sig", none],
    ["aws", "download", 28, "*.zip", none],
    ["aws", "key_download", 28, "*keyserver*", none],
    ["aws", "signature_verify", 2, "none", broken("fake/gpgv", 2)],
    ["aws", "extract", 9, "none", broken("fake/unzip", 9)],
    ["aws", "launch", 126, "none", brokenLaunch("aws")],
    ["gcloud", "version_lookup", 28, "*components-2.json", none],
    ["gcloud", "checksum_download", 28, "*/storage/v1/*", none],
    ["gcloud", "download", 28, "*.com/cloud-sdk-release/*", none],
    ["gcloud", "checksum_verify", 5, "none", broken("fake/md5sum", 5)],
    ["gcloud", "extract", 9, "none", broken("fake/tar", 9)],
    ["gcloud", "update_check_off", 7, "none", async () => await script(join(root, "fake", "tar"), 'mkdir -p "$4/google-cloud-sdk/bin" && printf "#!/bin/sh\\nexit 7\\n" > "$4/google-cloud-sdk/bin/gcloud" && chmod 755 "$4/google-cloud-sdk/bin/gcloud"')],
    ["gcloud", "launch", 126, "none", brokenLaunch("gcloud")],
  ] as const)("%s の %s で失敗すると、段の名前と終了コード %i を添え、URL の問い合わせの文字列は出さない（#3537）", async (cli, step, code, refused, prepare) => {
    await setup();
    await prepare();
    const result = await clisRefusing(refused, cli);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`用意できなかった CLI: ${cli}:${step}:${code}\n`);
    expect(result.stderr).not.toContain("op=get");
    expect(cliFailuresOf({ code: result.code, stdout: "", stderr: result.stderr })).toEqual({ cli_failures: [{ cli, step, exit_code: code }] });
    expect(await readdir(opt()).catch(() => [])).toEqual([]);
  });

  it("aws は、署名した鍵のフィンガープリントが違えば置かず、名前を出して 1 で終わる", async () => {
    await setup({ signer: "0".repeat(40) });
    const result = await clis("aws");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("用意できなかった CLI: aws:signature_verify:1\n");
    expect(await readdir(opt()).catch(() => [])).toEqual([]);
    expect(await readdir(bin()).catch(() => [])).toEqual([]);
  });

  it("gcloud は、配布物を配布元の置き場の要約値と照合し、更新の確かめを止めてから置く。gsutil と bq の入口も置く", async () => {
    await setup();
    expect(await clis("gcloud")).toEqual({ code: 0, stderr: "" });
    expect(run("gcloud")).toBe(`Google Cloud SDK ${GCLOUD_VERSION}`);
    expect(await Promise.all(["gsutil", "bq"].map(async (tool) => await realpath(join(bin(), tool))))).toEqual(await Promise.all(["gsutil", "bq"].map(async (tool) => join(await realpath(opt()), "google-cloud-sdk", "bin", tool))));
    expect(await readFile(join(opt(), "google-cloud-sdk", "properties"), "utf8")).toContain("--installation component_manager/disable_update_check true");
  });

  it("gcloud は、要約値が合わなければ置かず、名前を出して 1 で終わる", async () => {
    await setup({ md5: "0".repeat(32) });
    const result = await clis("gcloud");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("用意できなかった CLI: gcloud:checksum_verify:1\n");
    expect(await readdir(opt()).catch(() => [])).toEqual([]);
  });

  it("入っていれば、配布元に取りに行かず何もしない。AI の CLI は最新にしに行かない", async () => {
    await setup();
    await clis("aws", "gcloud");
    await rm(join(root, "fetched"));
    expect(await clis("aws", "gcloud")).toEqual({ code: 0, stderr: "" });
    expect(await fetched()).toBe("");
  });

  it("知らない名前は入れず、名前を出して 1 で終わる", async () => {
    await setup();
    const result = await clis("acme");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("用意できなかった CLI: acme\n");
    expect(await fetched()).toBe("");
  });
});
