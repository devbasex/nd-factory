import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";

// 再開用のコピーの中身をまとめる処理が、本物の一時のコンテナ（作業場所を読むだけでマウント・外とつながらない・--cap-drop ALL）の中で動くこと
// （docs/nd-factory/session-move.md の「コピーを作る時」）。イメージは ND_SESSION_IMAGE（無ければ git・tar・node の入った node:bookworm）。打つには Docker が要る

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const IMAGE = process.env["ND_SESSION_IMAGE"] ?? "public.ecr.aws/docker/library/node:bookworm";
const NAME = `nd-session-carry-it-${randomBytes(4).toString("hex")}`;
const WORK_VOLUME = `${NAME}-work`;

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
echo staged > a.txt; git add a.txt; echo working > a.txt; echo new > new.txt
chown -R node /work`;

let out: string;
beforeAll(async () => {
  out = await mkdtemp(join(tmpdir(), "nd-session-carry-it-"));
  await build({
    stdin: {
      contents: `import { packSessionCarry } from "./src/session-carry.ts";
import { mkdir } from "node:fs/promises";
await mkdir("/tmp/out");
const facts = { session_id: "ses_01935b4e-7c2a-7d10-8f3e-000000000001", machine_id: "mch_01935b4e-7c2a-7d10-8f3e-000000000009", generation: 1, created_at: "2026-12-24T00:00:00.000Z" };
console.log(JSON.stringify(await packSessionCarry({ facts, work: "/work", relay: "/nd-relay/none", out: "/tmp/out" })));`,
      resolveDir: PACKAGE,
      loader: "ts",
    },
    absWorkingDir: PACKAGE,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    outfile: join(out, "carry.mjs"),
    logLevel: "silent",
  });
  docker(["volume", "create", WORK_VOLUME]);
  docker(["run", "--rm", "--network", "none", "--mount", `type=volume,src=${WORK_VOLUME},dst=/work`, "--entrypoint", "bash", IMAGE, "-c", PREPARE]);
}, 300_000);
afterAll(async () => {
  spawnSync("docker", ["rm", "--force", NAME]);
  spawnSync("docker", ["volume", "rm", WORK_VOLUME]);
  await rm(out, { recursive: true, force: true });
});

it("読むだけでマウントした作業場所を、外とつながらないコンテナの中でまとめる", () => {
  const mount = `type=volume,src=${WORK_VOLUME},dst=/work,readonly`;
  docker(["create", "--name", NAME, "--user", "node", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--mount", mount, "--entrypoint", "node", IMAGE, "/opt/carry.mjs"]);
  docker(["cp", join(out, "carry.mjs"), `${NAME}:/opt/carry.mjs`]);
  const packed = JSON.parse(docker(["start", "--attach", NAME])) as Record<"first" | "rest", { file: string; bytes: number }>;
  docker(["cp", `${NAME}:${packed.first.file}`, join(out, "first.tar.zst")]);
  const names = spawnSync("bash", ["-c", 'node -e "process.stdout.write(require(\'node:zlib\').zstdDecompressSync(require(\'node:fs\').readFileSync(process.argv[1])))" "$1" | tar -tf -', "bash", join(out, "first.tar.zst")], { encoding: "utf8" }).stdout;
  expect(names.trim().split("\n")).toEqual(["manifest.json", "files/0"]);
  expect(packed.rest.bytes).toBeGreaterThan(0);
});
