import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// 開発コンテナの設置の手順（packages/contracts/data/nd-relay-container-setup.sh）を、一時のホームと一時の /nd-relay で打つ

const SCRIPT = fileURLToPath(new URL("../../../packages/contracts/data/nd-relay-container-setup.sh", import.meta.url));
const DOCKER_ID = "a".repeat(64);

let tmp: string;
let home: string;
let root: string;
let mountinfo: string;
beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "nd-relay-setup-")));
  home = join(tmp, "home");
  root = join(tmp, "nd-relay");
  mountinfo = join(tmp, "mountinfo");
  await mkdir(home);
  await mkdir(root);
  await writeFile(mountinfo, `1 2 0:1 /docker/containers/${DOCKER_ID}/hostname /etc/hostname rw - ext4 /dev/vda1 rw\n`);
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function runSetup(): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(
      "sh",
      [SCRIPT],
      { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, ND_RELAY_ROOT: root, ND_RELAY_MOUNTINFO: mountinfo, ND_RELAY_CONTAINER_NAME: "Dev Box" } },
      (error, stdout, stderr) => resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, output: `${stdout}${stderr}` }),
    );
  });
}

describe("nd-relay-container-setup.sh", () => {
  it("コンテナのディレクトリ・container.json・~/.claude/projects のリンクを作り、2 回目もコンテナの ID が変わらない", async () => {
    const first = await runSetup();
    expect(first.code).toBe(0);
    const id = (await readFile(join(home, ".config", "nd-relay", "container-id"), "utf8")).trim();
    expect(id).toMatch(/^dev-box-[0-9a-f]{6}$/);
    const dir = join(root, id);
    for (const sub of ["sessions", "in", "projects", "accounts"]) expect((await lstat(join(dir, sub))).isDirectory()).toBe(true);
    expect(JSON.parse(await readFile(join(dir, "container.json"), "utf8"))).toEqual({ docker_container_id: DOCKER_ID, name: "Dev Box" });
    expect((await lstat(join(home, ".claude", "projects"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(home, ".claude", "projects"))).toBe(join(dir, "projects"));
    expect(await readFile(join(home, ".config", "nd-relay", "env"), "utf8")).toContain(`NDF_RELAY_CONTAINER_ID=${id}`);

    const second = await runSetup();
    expect(second.code).toBe(0);
    expect((await readFile(join(home, ".config", "nd-relay", "container-id"), "utf8")).trim()).toBe(id);
    expect(await readlink(join(home, ".claude", "projects"))).toBe(join(dir, "projects"));
  });

  it("今ある会話ログをボリュームへ写し、実のディレクトリを持つアカウントの projects をボリュームへのリンクにする。~/.claude/projects へのリンクのアカウントは触らない", async () => {
    await mkdir(join(home, ".claude", "projects", "p"), { recursive: true });
    await writeFile(join(home, ".claude", "projects", "p", "s.jsonl"), "{}\n");
    const real = join(home, ".claude", "ndf", "accounts", "a2", "projects");
    await mkdir(join(real, "q"), { recursive: true });
    await writeFile(join(real, "q", "t.jsonl"), "{}\n");
    await mkdir(join(home, ".claude", "ndf", "accounts", "a1"), { recursive: true });
    await symlink(join(home, ".claude", "projects"), join(home, ".claude", "ndf", "accounts", "a1", "projects"));

    expect((await runSetup()).code).toBe(0);
    const id = (await readFile(join(home, ".config", "nd-relay", "container-id"), "utf8")).trim();
    const dir = join(root, id);
    expect(await readFile(join(dir, "projects", "p", "s.jsonl"), "utf8")).toBe("{}\n");
    expect(await readlink(real)).toBe(join(dir, "accounts", "a2", "projects"));
    expect(await readFile(join(dir, "accounts", "a2", "projects", "q", "t.jsonl"), "utf8")).toBe("{}\n");
    expect(await readlink(join(home, ".claude", "ndf", "accounts", "a1", "projects"))).toBe(join(home, ".claude", "projects"));
  });

  it("ボリュームが無ければ終了コード 1 で止まる", async () => {
    await rm(root, { recursive: true });
    const result = await runSetup();
    expect(result.code).toBe(1);
    expect(result.output).toContain("nd-relay");
  });
});
