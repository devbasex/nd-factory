import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { Decrypter, generateHybridIdentity, identityToRecipient } from "age-encryption";
import { build } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createCommandRunner } from "../src/command.ts";
import { sealCarry } from "../src/session-carry-seal.ts";

// 再開用のコピーを、本物の一時のコンテナ（作業場所を読むだけでマウント・外とつながらない・--cap-drop ALL）の中でまとめ、流しながら暗号化できること
// （docs/nd-factory/session-move.md の「コピーを作る時」）。イメージは ND_SESSION_IMAGE（無ければ git・tar・node の入った node:bookworm）。打つには Docker が要る

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const IMAGE = process.env["ND_SESSION_IMAGE"] ?? "public.ecr.aws/docker/library/node:bookworm";
const NAME = `nd-session-carry-it-${randomBytes(4).toString("hex")}`;
const WORK_VOLUME = `${NAME}-work`;
const FACTS = { session_id: "ses_01935b4e-7c2a-7d10-8f3e-000000000001", machine_id: "mch_01935b4e-7c2a-7d10-8f3e-000000000009", generation: 1, created_at: "2026-12-24T00:00:00.000Z" } as const;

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
}, 300_000);
afterAll(async () => {
  spawnSync("docker", ["rm", "--force", NAME]);
  spawnSync("docker", ["volume", "rm", WORK_VOLUME]);
  await rm(root, { recursive: true, force: true });
});

const seal = async (recipients: readonly string[], out: string) =>
  await sealCarry(
    {
      docker: createCommandRunner("docker", process.env),
      exec: async (args) => {
        const child = spawn("docker", [...args], { stdio: ["pipe", "pipe", "ignore"] });
        return { stream: Duplex.from({ readable: child.stdout, writable: child.stdin }), kill: () => void child.kill("SIGKILL") };
      },
      // 引数そのものは session-containers.test.ts が確かめる（session.sh の hold は sleep）
      containerArgs: async (_sessionId, seconds) => ["run", "--rm", "--init", "--detach", "--name", NAME, "--user", "node", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--mount", `type=volume,src=${WORK_VOLUME},dst=/work,readonly`, "--entrypoint", "sleep", IMAGE, String(seconds)],
      containerName: () => NAME,
      bundlePath,
    },
    { facts: FACTS, recipients, out, signal: AbortSignal.timeout(240_000) },
  );

it("読むだけでマウントした作業場所をまとめ、宛先のどちらの鍵でも開けて、ほかの鍵では開けない暗号文だけを残す。コンテナは消える", async () => {
  const [mine, other, stranger] = [await generateHybridIdentity(), await generateHybridIdentity(), await generateHybridIdentity()];
  const out = join(root, "sealed");
  await mkdir(out);
  const sealed = await seal([await identityToRecipient(mine), await identityToRecipient(other)], out);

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
  expect(spawnSync("docker", ["container", "inspect", NAME]).status).not.toBe(0);
}, 300_000);
