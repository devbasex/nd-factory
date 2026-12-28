import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { Decrypter, generateHybridIdentity, identityToRecipient } from "age-encryption";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { type CommandRunner, createCommandRunner } from "../src/command.ts";
import type { EditorExec } from "../src/editor.ts";
import { IMAGE_RUNTIME, SCRIPT, sessionNames } from "../src/session-containers.ts";
import { createLinkWorld, type LinkSide, type LinkWorld } from "./fixtures/session-links.ts";
import { MACHINE_ID } from "./support.ts";

// 再開用のコピーを、本物の一時のコンテナ（作業場所を読むだけでマウント・外とつながらない・--cap-drop ALL）の中でまとめ、流しながら暗号化できること
// と、別の PC に見立てた別のボリュームのコンテナで、それを開いて作業場所へ戻せること（docs/nd-factory/session-move.md の「コピーを作る時」「移した先での戻し方」）。イメージは ND_SESSION_IMAGE（無ければ git・tar・node の入った node:bookworm）。打つには Docker が要る

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const IMAGE = process.env["ND_SESSION_IMAGE"] ?? "public.ecr.aws/docker/library/node:bookworm";
/** 同じ Docker を使うほかの実行とぶつからないよう、実行ごとに変える */
const SESSION = `ses_01935b4e-7c2a-7d10-8f3e-${randomBytes(6).toString("hex")}`;
const NAMES = sessionNames(SESSION, MACHINE_ID);
const WORK_VOLUME = NAMES.work;
const OTHER = `nd-session-carry-it-${randomUUID()}`;
const LABELS = ["--label", `dev.nd-factory.machine=${MACHINE_ID}`, "--label", `dev.nd-factory.session=${SESSION}`, "--label", "dev.nd-factory.role=session"];
const FACTS = { session_id: SESSION, machine_id: MACHINE_ID, generation: 1, created_at: "2026-12-24T00:00:00.000Z" } as const;

function docker(args: readonly string[]): string {
  const result = spawnSync("docker", [...args], { encoding: "utf8", timeout: 120_000 });
  if (result.status !== 0) throw new Error(`docker ${args[0] ?? ""} が失敗した: ${result.stderr}`);
  return result.stdout;
}

const PREPARE = `set -e
export GIT_AUTHOR_NAME=acme-dev GIT_AUTHOR_EMAIL=ops@example.com GIT_COMMITTER_NAME=acme-dev GIT_COMMITTER_EMAIL=ops@example.com
git init -q -b main /work/web; cd /work/web
echo one > a.txt; git add .; git commit -qm seed
git remote add origin https://github.com/acme/web.git
git update-ref refs/remotes/origin/main HEAD; git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
echo staged > a.txt; git add a.txt; echo working > a.txt; head -c 3000000 /dev/urandom > new.bin
chown -R node /work`;

let root: string;
let bundlePath: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-session-carry-it-"));
  bundlePath = join(root, "nd-runtime.mjs");
  await build({
    stdin: { contents: 'import { main } from "./src/main.ts";\nprocess.exitCode = await main(process.argv.slice(2), process.env);\n', resolveDir: PACKAGE, sourcefile: "entry.ts", loader: "ts" },
    absWorkingDir: PACKAGE,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    outfile: bundlePath,
    // 配布物の束ね（scripts/bundle.ts）が入れる値。まとめる処理は使わないので、作り物の値を入れる
    define: { __ND_RUNTIME_VERSION__: '"0.0.0-test"', __ND_SE_HELPER_SOURCE__: '""', __ND_SESSION_FILES__: "{}", __ND_SESSION_IMAGE__: '""' },
    banner: { js: 'import { createRequire as __ndCreateRequire } from "node:module"; const require = __ndCreateRequire(import.meta.url);' },
    logLevel: "silent",
  });
  docker(["volume", "create", WORK_VOLUME]);
  docker(["run", "--rm", "--network", "none", "--mount", `type=volume,src=${WORK_VOLUME},dst=/work`, "--entrypoint", "bash", IMAGE, "-c", PREPARE]);
  // 止まったセッションのコンテナ
  docker(["create", "--name", NAMES.container, ...LABELS, IMAGE, "true"]);
}, 300_000);
let world: LinkWorld | undefined;
afterEach(async () => await world?.close());
afterAll(async () => {
  spawnSync("docker", ["rm", "--force", "--volumes", NAMES.container, NAMES.carry]);
  spawnSync("docker", ["volume", "rm", WORK_VOLUME, OTHER]);
  await rm(root, { recursive: true, force: true });
});

const exec = async (args: readonly string[]): Promise<EditorExec> => {
  const child = spawn("docker", [...args], { stdio: ["pipe", "pipe", "ignore"] });
  return { stream: Duplex.from({ readable: child.stdout, writable: child.stdin }), kill: () => void child.kill("SIGKILL") };
};

const runner = createCommandRunner("docker", process.env);
/** 本体のひな形のうち、公開のイメージに無い session.sh の `hold` を sleep に、会話ログの置き場を外したものに替えて打つ。引数そのものは session-carry-work.test.ts が確かめる */
const real: CommandRunner = async (args, opts) => {
  if (args[0] !== "run") return await runner(args, opts);
  const relay = args.findIndex((arg) => arg.startsWith("type=volume,src=nd-relay,"));
  const at = args.indexOf(SCRIPT[0]!);
  return await runner([...args.slice(0, relay - 1), "--user", "node", ...args.slice(relay + 1, at), "sleep", args.at(-1)!], opts);
};
const start = async (side: LinkSide): Promise<LinkWorld> => (world = await createLinkWorld(side, [], { docker: real, exec, sessionParts: { containersAllowed: () => true, bundlePath } }));

it("本体が、読むだけでマウントした作業場所をまとめ、宛先のどちらの鍵でも開けて、ほかの鍵では開けない暗号文だけを残す。コンテナは消える", async () => {
  const [mine, other, stranger] = [await generateHybridIdentity(), await generateHybridIdentity(), await generateHybridIdentity()];
  const out = join(root, "sealed");
  await mkdir(out);
  const { carries } = await start("本体");
  const sealed = await carries.seal({ facts: FACTS, recipients: [await identityToRecipient(mine), await identityToRecipient(other)], out, signal: AbortSignal.timeout(240_000) });

  expect((await readdir(out)).sort()).toEqual(["first.age", "rest.age"]);
  const { mode, size } = await stat(sealed.first.file);
  expect([mode & 0o777, size]).toEqual([0o600, sealed.first.bytes]);
  const body = new Uint8Array(await readFile(sealed.first.file));
  const open = async (identity: string): Promise<Uint8Array> => {
    const opening = new Decrypter();
    opening.addIdentity(identity);
    return await opening.decrypt(body);
  };
  await expect(open(stranger)).rejects.toThrow();
  const plain = await open(mine);
  expect(Buffer.from(await open(other)).equals(plain)).toBe(true);
  await writeFile(join(root, "first.tar.zst"), plain);
  const names = spawnSync("bash", ["-c", 'node -e "process.stdout.write(require(\'node:zlib\').zstdDecompressSync(require(\'node:fs\').readFileSync(process.argv[1])))" "$1" | tar -tf -', "bash", join(root, "first.tar.zst")], { encoding: "utf8" }).stdout;
  expect(names.trim().split("\n").slice(0, 2)).toEqual(["manifest.json", "files/0"]);
  expect(spawnSync("docker", ["container", "inspect", NAMES.carry]).status).not.toBe(0);
}, 300_000);

it("コンテナの部分がまとめ、別の PC に見立てたボリュームのコンテナで開くと、ステージした中身・作業中の中身・追跡していないファイルが戻る", async () => {
  const mine = await generateHybridIdentity();
  const out = join(root, "moving");
  await mkdir(out);
  const { carries } = await start("コンテナの部分");
  const sealed = await carries.seal({ facts: FACTS, recipients: [await identityToRecipient(mine)], out, signal: AbortSignal.timeout(240_000) });
  // GitHub からの clone は、始める手順がコンテナで済ませている。ここでは、元の場所の push 済みのコミットから作る
  const clone = `set -e
git config --global --add safe.directory '*'
git clone -q /from/web /work/web; git -C /work/web remote set-url origin https://github.com/acme/web.git
chown -R node /work /nd-relay; exec sleep 600`;
  docker(["volume", "create", OTHER]);
  docker(["rm", NAMES.container]);
  docker(["run", "--detach", "--init", "--name", NAMES.container, ...LABELS, "--network", "none", "--mount", `type=volume,src=${WORK_VOLUME},dst=/from,readonly`, "--mount", `type=volume,src=${OTHER},dst=/work`, "--mount", "type=volume,dst=/nd-relay", "--entrypoint", "bash", IMAGE, "-c", clone]);
  const inside = (script: string): string => docker(["exec", "--user", "node", NAMES.container, "bash", "-c", script]);
  await vi.waitFor(() => expect(inside("stat -c %U /nd-relay")).toBe("node\n"), { timeout: 60_000, interval: 500 });
  docker(["exec", NAMES.container, "mkdir", "-p", dirname(IMAGE_RUNTIME)]);
  docker(["cp", bundlePath, `${NAMES.container}:${IMAGE_RUNTIME}`]);
  docker(["exec", NAMES.container, "chmod", "644", IMAGE_RUNTIME]);

  const signal = AbortSignal.timeout(120_000);
  expect(await carries.open({ part: "first", file: sealed.first.file, identity: mine, facts: FACTS, signal })).toEqual({ runs: "none", interrupted: [], kept: 0, omitted: [] });
  expect(await carries.open({ part: "rest", file: sealed.rest.file, identity: mine, facts: FACTS, signal })).toMatchObject({ kept: 0 });
  expect(inside("cd /work/web && git status --porcelain && git show :a.txt && cat a.txt && sha256sum < new.bin")).toBe(
    `MM a.txt\n?? new.bin\nstaged\nworking\n${docker(["run", "--rm", "--network", "none", "--mount", `type=volume,src=${WORK_VOLUME},dst=/work,readonly`, "--entrypoint", "sha256sum", IMAGE, "/work/web/new.bin"]).split(" ")[0]}  -\n`,
  );
}, 300_000);
