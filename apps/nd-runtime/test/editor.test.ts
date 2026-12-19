import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { editorExecArgs, editorReadonly, editorReadonlyArgs } from "../src/editor.ts";

// セッションのエディター（session-editor.md の「コンテナの中」「配り方とメモリ」「AI が編集しているファイル」）。
// session.sh の editor と editor-readonly を、偽の code-server で打つ。偽は受けた引数を書き、--socket の UNIX ソケットで受けた字をそのまま返す

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const DOCKERFILE = fileURLToPath(new URL("../session/Dockerfile", import.meta.url));

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-editor-"));
  await mkdir(join(root, "work", ".nd", "run"), { recursive: true });
  await mkdir(join(root, "work", "web"), { recursive: true });
  const fake = join(root, "code-server");
  await writeFile(
    fake,
    `#!/usr/bin/env node
const { appendFileSync, chmodSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(root, "started"))}, JSON.stringify(args) + "\\n");
// 開いている窓でファイルを開く（--reuse-window）ときは、引数を書いて終わる
if (args.includes("--reuse-window")) process.exit(0);
const socket = args[args.indexOf("--socket") + 1];
const server = require("node:net").createServer((c) => c.pipe(c));
server.listen(socket, () => chmodSync(socket, parseInt(args[args.indexOf("--socket-mode") + 1], 8)));
`,
  );
  await chmod(fake, 0o755);
});
afterEach(async () => {
  // 偽の code-server は裏に残るので止める
  await new Promise((resolve) => execFile("pkill", ["-f", join(root, "code-server")], () => resolve(null)));
  await rm(root, { recursive: true, force: true });
});

const scriptEnv = () => ({ PATH: env["PATH"] ?? "", HOME: join(root, "work", ".nd", "home"), ND_WORK: join(root, "work"), ND_CODE_SERVER: join(root, "code-server") });

/** editor を打ち、標準入力へ text を送って、返った字を読む */
async function connect(text: string): Promise<{ code: number; out: string }> {
  return await new Promise((resolve) => {
    const child = spawn("bash", [SCRIPT, "editor", "acme/web"], { env: scriptEnv() });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.length >= text.length) child.stdin.end();
    });
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
    child.stdin.write(text);
  });
}

const started = async (): Promise<string[][]> =>
  (await readFile(join(root, "started"), "utf8").catch(() => ""))
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as string[]);

async function readonly(state: "on" | "off"): Promise<number> {
  return await new Promise((resolve) => execFile("bash", [SCRIPT, "editor-readonly", state], { env: scriptEnv() }, (error) => resolve(error === null ? 0 : Number(error.code))));
}

describe("session.sh の editor", () => {
  it("使っていない間は動かず、最初の接続で起動し、2 本目の接続では起動し直さない", async () => {
    expect(await started()).toEqual([]);
    expect(await connect("GET / HTTP/1.1\r\n\r\n")).toEqual({ code: 0, out: "GET / HTTP/1.1\r\n\r\n" });
    expect(await connect("second")).toEqual({ code: 0, out: "second" });
    expect(await started()).toHaveLength(1);
  });

  it("code-server は UNIX ソケット（モード 600）だけで待ち、TCP のポートを開かず、接続が無くなって 5 分で止まる引数で起動する", async () => {
    await connect("x");
    const [args = []] = await started();
    const socket = join(root, "work", ".nd", "run", "editor.sock");
    expect(args.slice(args.indexOf("--socket"), args.indexOf("--socket") + 2)).toEqual(["--socket", socket]);
    expect(args.slice(args.indexOf("--socket-mode"), args.indexOf("--socket-mode") + 2)).toEqual(["--socket-mode", "600"]);
    expect(args.slice(args.indexOf("--idle-timeout-seconds"), args.indexOf("--idle-timeout-seconds") + 2)).toEqual(["--idle-timeout-seconds", "300"]);
    expect(args.slice(args.indexOf("--auth"), args.indexOf("--auth") + 2)).toEqual(["--auth", "none"]);
    for (const flag of ["--disable-telemetry", "--disable-update-check", "--disable-proxy", "--disable-getting-started-override", "--disable-workspace-trust"]) expect(args).toContain(flag);
    for (const flag of ["--bind-addr", "--port", "--host", "--link"]) expect(args.join(" ")).not.toContain(flag);
    expect(args.at(-1)).toBe(join(root, "work", "web"));
    expect((await stat(socket)).mode & 0o777).toBe(0o600);
  });

  it("拡張機能・設定は /work/.nd/editor/ に置き、利用状況の送信と自動の更新を切る設定を既定に置く", async () => {
    await connect("x");
    const [args = []] = await started();
    const editor = join(root, "work", ".nd", "editor");
    expect(args.slice(args.indexOf("--user-data-dir"), args.indexOf("--user-data-dir") + 2)).toEqual(["--user-data-dir", join(editor, "data")]);
    expect(args.slice(args.indexOf("--extensions-dir"), args.indexOf("--extensions-dir") + 2)).toEqual(["--extensions-dir", join(editor, "extensions")]);
    expect(JSON.parse(await readFile(join(editor, "data", "User", "settings.json"), "utf8"))).toEqual({
      "telemetry.telemetryLevel": "off",
      "extensions.autoUpdate": false,
      "extensions.autoCheckUpdates": false,
      "update.mode": "none",
    });
  });
});

describe("session.sh の editor-open", () => {
  const open = async (...args: string[]): Promise<{ code: number; out: string }> =>
    await new Promise((resolve) => execFile("bash", [SCRIPT, "editor-open", "acme/web", ...args], { env: scriptEnv() }, (error, stdout) => resolve({ code: error === null ? 0 : Number(error.code), out: stdout.trim() })));
  const workspace = () => join(root, "work", "web");
  const reused = async () => (await started()).filter((args) => args.includes("--reuse-window"));

  it("開いている VS Code に、メインの作業場所のファイルのその行を出させ、開いた作業場所を書く", async () => {
    expect(await open("src/a.ts", "12")).toEqual({ code: 0, out: "main" });
    expect(await reused()).toEqual([["--user-data-dir", join(root, "work", ".nd", "editor", "data"), "--reuse-window", `${workspace()}/src/a.ts:12`]]);
  });

  it("Issue の番号があり、その実行の作業場所にファイルが残っていればそちらを開き、無ければメインの作業場所を開く", async () => {
    await mkdir(join(workspace(), ".worktrees", "run", "7", "src"), { recursive: true });
    await writeFile(join(workspace(), ".worktrees", "run", "7", "src", "a.ts"), "x");
    expect(await open("src/a.ts", "3", "7")).toEqual({ code: 0, out: "worktree" });
    expect(await open("src/a.ts", "3", "8")).toEqual({ code: 0, out: "main" });
    expect((await reused()).map((args) => args.at(-1))).toEqual([`${workspace()}/.worktrees/run/7/src/a.ts:3`, `${workspace()}/src/a.ts:3`]);
  });

  it("作業場所の外の path と、数でない行は打たずに断る", async () => {
    for (const args of [["../secret", "1"], ["/etc/passwd", "1"], ["src/../../x", "1"], ["a.ts", "1;rm"]]) expect((await open(...args)).code, args.join(" ")).toBe(2);
    expect(await reused()).toEqual([]);
  });
});

describe("session.sh の editor-readonly", () => {
  const machine = () => join(root, "work", ".nd", "editor", "data", "Machine", "settings.json");

  it("on で読むだけにし、off で戻す。ほかのマシンの設定は残す", async () => {
    await mkdir(join(root, "work", ".nd", "editor", "data", "Machine"), { recursive: true });
    await writeFile(machine(), JSON.stringify({ "editor.tabSize": 2 }));
    expect(await readonly("on")).toBe(0);
    expect(JSON.parse(await readFile(machine(), "utf8"))).toEqual({ "editor.tabSize": 2, "files.readonlyInclude": { "**": true } });
    expect(await readonly("off")).toBe(0);
    expect(JSON.parse(await readFile(machine(), "utf8"))).toEqual({ "editor.tabSize": 2 });
  });

  it("会話が作業中の間だけ読むだけにする", () => {
    expect(editorReadonly("working")).toBe(true);
    for (const state of ["waiting", "asking", "ended"] as const) expect(editorReadonly(state)).toBe(false);
    expect(editorReadonlyArgs("nd-s-1", "working").slice(-2)).toEqual(["editor-readonly", "on"]);
    expect(editorReadonlyArgs("nd-s-1", "asking").slice(-2)).toEqual(["editor-readonly", "off"]);
  });
});

describe("editorExecArgs", () => {
  it("接続ごとの docker exec -i で、ポートの公開も権限の追加も無く、環境変数は EXTENSIONS_GALLERY（Open VSX）だけを渡す", () => {
    const args = editorExecArgs("nd-s-1", "acme/web");
    expect(args.slice(0, 2)).toEqual(["exec", "--interactive"]);
    expect(args.slice(-2)).toEqual(["editor", "acme/web"]);
    const envs = args.flatMap((arg, i) => (args[i - 1] === "--env" ? [arg.slice(0, arg.indexOf("="))] : []));
    expect(envs).toEqual(["EXTENSIONS_GALLERY"]);
    expect(JSON.parse(args[args.indexOf("--env") + 1]?.slice("EXTENSIONS_GALLERY=".length) ?? "")).toMatchObject({ serviceUrl: expect.stringMatching(/^https:\/\/open-vsx\.org\//) });
    for (const flag of ["--publish", "-p", "--privileged", "--cap-add", "--user", "--network"]) expect(args).not.toContain(flag);
  });
});

// イメージの code-server の段の RUN を取り出し、配布元の代わりに、最新のリリースの JSON と手元の tar.gz を返す curl と、置き場を一時のディレクトリへ替えて打つ
describe("イメージの code-server の段", () => {
  async function installStep(): Promise<string> {
    const text = await readFile(DOCKERFILE, "utf8");
    const stage = text.slice(text.indexOf("AS code-server"));
    const run = stage.slice(stage.indexOf("RUN ") + 4, stage.indexOf("\nFROM "));
    return run.replaceAll("\\\n", " ").replaceAll("/opt/code-server", join(root, "opt", "code-server")).replaceAll("/tmp/code-server.tar.gz", join(root, "download.tar.gz"));
  }

  async function release(): Promise<string> {
    const dir = join(root, "release", "code-server-0.0.0-linux-arm64", "bin");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "code-server"), "#!/bin/sh\necho 0.0.0\n", { mode: 0o755 });
    const tarball = join(root, "release.tar.gz");
    await new Promise((resolve, reject) => execFile("tar", ["-czf", tarball, "-C", join(root, "release"), "code-server-0.0.0-linux-arm64"], (error) => (error === null ? resolve(null) : reject(error))));
    const bin = join(root, "bin");
    await mkdir(bin, { recursive: true });
    // 最新のリリースを聞かれたら、資産の digest に RELEASE_DIGEST を入れた JSON を返す。ほかは渡された URL を書き、-o の先へ手元の tar.gz を写す。uname は aarch64 を返す
    const latest = JSON.stringify({ tag_name: "v0.0.0", assets: [{ name: "code-server-0.0.0-linux-amd64.tar.gz", digest: `sha256:${"0".repeat(64)}` }, { name: "code-server-0.0.0-linux-arm64.tar.gz", digest: "sha256:DIGEST" }] });
    await writeFile(join(bin, "curl"), `#!/bin/sh\nfor a; do case "$prev" in *o) out=$a ;; esac; prev=$a; done\ncase "$prev" in *api.github.com*) echo '${latest}' | sed "s/DIGEST/$RELEASE_DIGEST/"; exit 0 ;; esac\necho "$prev" > ${join(root, "url")}\ncp ${tarball} "$out"\n`, { mode: 0o755 });
    await writeFile(join(bin, "uname"), "#!/bin/sh\necho aarch64\n", { mode: 0o755 });
    return createHash("sha256").update(await readFile(tarball)).digest("hex");
  }

  async function install(sha256: string): Promise<{ code: number; out: string }> {
    const command = await installStep();
    return await new Promise((resolve) =>
      execFile(
        "bash",
        ["-euo", "pipefail", "-c", command],
        { env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, RELEASE_DIGEST: sha256 } },
        (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), out: `${stdout}${stderr}` }),
      ),
    );
  }

  it("配布元の最新のリリースの linux-arm64 の配布物を、リリースの資産の SHA-256 と合えば入れる", async () => {
    const sha256 = await release();
    const result = await install(sha256);
    expect(result).toMatchObject({ code: 0 });
    expect(result.out).toContain("0.0.0");
    expect((await readFile(join(root, "url"), "utf8")).trim()).toBe("https://github.com/coder/code-server/releases/download/v0.0.0/code-server-0.0.0-linux-arm64.tar.gz");
    expect((await stat(join(root, "opt", "code-server", "bin", "code-server"))).isFile()).toBe(true);
  });

  it("リリースの資産の SHA-256 と合わなければ、展開せずに組み立てを止める", async () => {
    await release();
    const result = await install("f".repeat(64));
    expect(result.code).not.toBe(0);
    await expect(stat(join(root, "opt", "code-server"))).rejects.toThrow();
  });

  it("版と SHA-256 を Dockerfile に書かない（組み立てた時点の最新を使う。#1363）", async () => {
    const text = await readFile(DOCKERFILE, "utf8");
    expect(text).not.toMatch(/CODE_SERVER_VERSION|CODE_SERVER_SHA256|[0-9a-f]{64}/);
  });
});
