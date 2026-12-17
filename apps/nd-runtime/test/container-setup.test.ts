import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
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

function runSetup(shared = false): Promise<{ code: number; output: string }> {
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, ND_RELAY_ROOT: root, ND_RELAY_MOUNTINFO: mountinfo, ND_RELAY_CONTAINER_NAME: "Dev Box" };
  return new Promise((resolve) => {
    execFile(
      "sh",
      [SCRIPT],
      { env: shared ? { ...env, ND_RELAY_SHARED_ACCOUNTS: "1" } : env },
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

  describe("セッションのコンテナ（アカウントの置き場を同じ PC のセッションで共有する）", () => {
    // セッションのコンテナでは、ホームの場所は同じで、ホームと nd-relay はコンテナごと、アカウントの置き場は共有する。
    // 一時のホームと nd-relay を名前の変更で入れ替えて、別のコンテナとして打つ
    const accounts = () => join(home, ".claude", "ndf", "accounts");
    async function switchTo(from: string, to: string): Promise<void> {
      const shared = join(tmp, "shared-accounts");
      await rename(accounts(), shared);
      await rename(home, join(tmp, `home-${from}`));
      await rename(root, join(tmp, `root-${from}`));
      const nextHome = join(tmp, `home-${to}`);
      const nextRoot = join(tmp, `root-${to}`);
      if ((await lstat(nextHome).catch(() => null)) === null) {
        await mkdir(join(home, ".claude", "ndf"), { recursive: true });
        await mkdir(root);
      } else {
        await rename(nextHome, home);
        await rename(nextRoot, root);
      }
      await rename(shared, accounts());
    }
    const containerDir = async () => join(root, (await readFile(join(home, ".config", "nd-relay", "container-id"), "utf8")).trim());

    it("実のディレクトリの projects は、中の会話ログを自分の置き場へ写してから ~/.claude/projects へのリンクにする", async () => {
      const real = join(accounts(), "a2", "projects");
      await mkdir(join(real, "q"), { recursive: true });
      await writeFile(join(real, "q", "t.jsonl"), "{}\n");

      expect((await runSetup(true)).code).toBe(0);
      const dir = await containerDir();
      expect(await readlink(real)).toBe(join(home, ".claude", "projects"));
      expect(await readFile(join(dir, "accounts", "a2", "projects", "q", "t.jsonl"), "utf8")).toBe("{}\n");
      expect((await readdir(join(accounts(), "a2"))).filter((name) => name.startsWith("projects.before-nd-relay."))).toHaveLength(1);
    });

    it("nd-relay の下（別のセッションの置き場）を指す既存のリンクは ~/.claude/projects へ向け直し、ほかの場所へのリンクは触らない", async () => {
      await mkdir(join(accounts(), "a1"), { recursive: true });
      await symlink(join(root, "other-session", "accounts", "a1", "projects"), join(accounts(), "a1", "projects"));
      const custom = join(tmp, "custom-projects");
      await mkdir(custom);
      await mkdir(join(accounts(), "a3"), { recursive: true });
      await symlink(custom, join(accounts(), "a3", "projects"));

      expect((await runSetup(true)).code).toBe(0);
      expect(await readlink(join(accounts(), "a1", "projects"))).toBe(join(home, ".claude", "projects"));
      expect(await readlink(join(accounts(), "a3", "projects"))).toBe(custom);
    });

    it("2 つのセッションが同じアカウントを使っても、会話ログはそれぞれの置き場に書かれる", async () => {
      await mkdir(join(accounts(), "a2", "projects"), { recursive: true });
      expect((await runSetup(true)).code).toBe(0);
      const dirA = await containerDir();
      await writeFile(join(accounts(), "a2", "projects", "from-a.jsonl"), "a\n");

      await switchTo("a", "b");
      expect((await runSetup(true)).code).toBe(0);
      const dirB = await containerDir();
      expect(dirB).not.toBe(dirA);
      await writeFile(join(accounts(), "a2", "projects", "from-b.jsonl"), "b\n");
      expect(await readdir(join(dirB, "projects"))).toEqual(["from-b.jsonl"]);

      await switchTo("b", "a");
      expect((await runSetup(true)).code).toBe(0);
      await writeFile(join(accounts(), "a2", "projects", "from-a-again.jsonl"), "a\n");
      expect((await readdir(join(dirA, "projects"))).sort()).toEqual(["from-a-again.jsonl", "from-a.jsonl"]);
    });
  });
});
