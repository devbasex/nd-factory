import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { env } from "node:process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { root, useSessionRoot } from "./fixtures/session-root.ts";
import { SCRIPT_TIMEOUT } from "./fixtures/session-script.ts";

useSessionRoot();

describe("session.sh", SCRIPT_TIMEOUT, () => {
  describe("認証を外す・状態を読む", () => {
    const NDF = {
      ok: 'rm -rf "$HOME/.claude/ndf/accounts/$4"',
      in_use: `echo '{"cause":{"kind":"refused"}}'; exit 1`,
      locked: `echo '{"cause":{"kind":"store_in_use"}}'; exit 1`,
    };
    /** 一時のホームに作り物の認証情報を置き、偽の CLI で手順を打つ */
    const auth = async (args: string[], ndf = NDF.ok, gh = "", list = '{"items":[]}') => {
      const bin = join(root, "bin");
      await mkdir(bin, { recursive: true });
      // どの CLI も、相手の側の取り消しに失敗する
      for (const name of ["gh", "codex", "kiro-cli"]) await writeFile(join(bin, name), '#!/bin/sh\ncase "$*" in *logout*) exit 1 ;; esac\n', { mode: 0o755 });
      if (gh !== "") await writeFile(join(bin, "gh"), `#!/bin/sh\n${gh}\n`, { mode: 0o755 });
      await writeFile(join(bin, "timeout"), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 });
      await writeFile(join(bin, "ndf"), `#!/bin/bash\n[ "$3" = list ] && echo '${list}' && exit 0\n${ndf}\n`, { mode: 0o755 });
      const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
      return await new Promise<{ code: number; stdout: string }>((resolve) =>
        execFile("bash", [script, ...args], { env: { PATH: `${bin}:${env["PATH"] ?? ""}`, HOME: root } }, (error, stdout) => resolve({ code: error === null ? 0 : Number(error.code), stdout })),
      );
    };
    const put = async (path: string, text: string) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    };
    const statuses = async () => JSON.parse((await auth(["status"])).stdout) as Record<string, unknown>;
    const has = async (path: string) => await readFile(join(root, path)).then(() => true, () => false);

    it("相手の側の取り消しに失敗しても、GitHub と Codex の認証情報を消し、状態が未設定になる", async () => {
      await put(".config/gh/hosts.yml", "github.com:\n    oauth_token: example\n");
      await put(".codex/auth.json", "{}");
      expect(await statuses()).toMatchObject({ github: "ready", codex: "ready", kiro: "unset" });
      expect((await auth(["logout", "github"])).code).toBe(0);
      expect((await auth(["logout", "codex"])).code).toBe(0);
      expect([await has(".config/gh/hosts.yml"), await has(".codex/auth.json")]).toEqual([false, false]);
      expect(await statuses()).toMatchObject({ github: "unset", codex: "unset" });
      // もう無いものを外しても失敗しない
      expect((await auth(["logout", "github"])).code).toBe(0);
    });

    it("GitHub のログインは、workflow の権限も求める（#781）", async () => {
      expect((await auth(["login", "github"], NDF.ok, 'echo "$@"')).stdout.trim()).toBe("auth login --hostname github.com --git-protocol https --web --scopes workflow");
    });

    it.each([
      ["workflow が無い", "printf 'HTTP/2.0 200 OK\\r\\nX-Oauth-Scopes: gist, read:org, repo\\r\\n\\r\\n{}'", true],
      ["workflow がある", "printf 'HTTP/2.0 200 OK\\r\\nX-Oauth-Scopes: gist, read:org, repo, workflow\\r\\n\\r\\n{}'", false],
      ["権限の一覧が空", "printf 'HTTP/2.0 200 OK\\r\\nX-Oauth-Scopes: \\r\\n\\r\\n{}'", false],
      ["権限の一覧が返らない", "printf 'HTTP/2.0 200 OK\\r\\n\\r\\n{}'", false],
      ["GitHub に届かない", "exit 1", false],
    ])("GitHub の権限の一覧: %s（#781）", async (_name, api, missing) => {
      await put(".config/gh/hosts.yml", "github.com:\n    oauth_token: example-github-token\n");
      const { code, stdout } = await auth(["status"], NDF.ok, `[ "$1" = auth ] && echo example-github-token && exit 0\n${api}`);
      expect(code).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ github: "ready", github_workflow_missing: missing });
      expect(stdout).not.toContain("example-github-token");
    });

    it("Kiro は、認証の行を消し、消した値をファイルに残さない", async () => {
      const db = ".local/share/kiro-cli/data.sqlite3";
      await put(db, "");
      const sql = new DatabaseSync(join(root, db));
      sql.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT); INSERT INTO auth_kv VALUES ('kirocli:odic:token', 'example-kiro-token')");
      sql.close();
      expect(await statuses()).toMatchObject({ kiro: "ready" });
      expect((await auth(["logout", "kiro"])).code).toBe(0);
      expect(await readFile(join(root, db), "latin1")).not.toContain("example-kiro-token");
      expect(await statuses()).toMatchObject({ kiro: "unset" });
    });

    it("Kiro の本体が入っていなくても、入口は取りに行かず、ログインの記録で状態を出し、ログアウトで認証の行を消す（#1442）", async () => {
      const db = ".local/share/kiro-cli/data.sqlite3";
      await put(db, "");
      const sql = new DatabaseSync(join(root, db));
      sql.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT); INSERT INTO auth_kv VALUES ('kirocli:odic:token', 'example-kiro-token')");
      sql.close();
      const bin = join(root, "bin");
      await auth(["status"]);
      // 本物の入口を置き、配布元へ届いたら印を残す curl を置く
      await writeFile(join(bin, "kiro-cli"), await readFile(fileURLToPath(new URL("../session/kiro.sh", import.meta.url))), { mode: 0o755 });
      await writeFile(join(bin, "curl"), `#!/bin/sh\ntouch "${join(root, "fetched")}"\nexit 22\n`, { mode: 0o755 });
      const { code, stdout } = await new Promise<{ code: number; stdout: string }>((resolve) =>
        execFile("bash", [fileURLToPath(new URL("../session/session.sh", import.meta.url)), "status"], { env: { PATH: `${bin}:${env["PATH"] ?? ""}`, HOME: root } }, (error, out) => resolve({ code: error === null ? 0 : Number(error.code), stdout: out })),
      );
      expect([code, (JSON.parse(stdout) as { kiro: string }).kiro]).toEqual([0, "ready"]);
      const logout = await new Promise<number>((resolve) =>
        execFile("bash", [fileURLToPath(new URL("../session/session.sh", import.meta.url)), "logout", "kiro"], { env: { PATH: `${bin}:${env["PATH"] ?? ""}`, HOME: root } }, (error) => resolve(error === null ? 0 : Number(error.code))),
      );
      expect(logout).toBe(0);
      expect(await readFile(join(root, db), "latin1")).not.toContain("example-kiro-token");
      expect(await has("fetched")).toBe(false);
    });

    it("Claude アカウントは ndf relay account list の oauth と API キーの行を、同じ順で、フロントに出す項目だけにして出す（#1238）", async () => {
      const row = { name: "main", kind: "oauth", email: "ops@example.com", org_name: "acme", state: "使える", percent: 10, five_hour: 10, seven_day: 5, five_hour_resets_at: "2026-12-18T05:00:00+00:00", seven_day_resets_at: null, pinned: true, fetched_at: "2026-12-18T00:00:00+00:00", error: null };
      const list = JSON.stringify({
        items: [
          { ...row, capacity_declared: {}, token: "example-token" },
          { name: "metered", kind: "metered", source: "env", keys: ["EXAMPLE"], state: "環境変数の設定" },
          { name: "key", kind: "api_key", account: "example", monthly_usd: 100, state: "使える" },
        ],
      });
      const { code, stdout } = await auth(["status"], NDF.ok, "", list);
      expect(code).toBe(0);
      const nulls = { email: null, org_name: null, percent: null, five_hour: null, seven_day: null, five_hour_resets_at: null, seven_day_resets_at: null, pinned: null, fetched_at: null, error: null };
      expect((JSON.parse(stdout) as { accounts: unknown }).accounts).toEqual([row, { ...nulls, name: "key", kind: "api_key", state: "使える" }]);
      expect(stdout).not.toContain("example-token");
    });

    it("CLI が作っただけのファイルがあっても、未設定とみなす", async () => {
      await put(".codex/tmp/lock", "x");
      await put(".config/gh/config.yml", "version: 1\n");
      expect(await statuses()).toMatchObject({ github: "unset", codex: "unset", kiro: "unset" });
    });

    it.each([
      ["使うセッションが無い", NDF.ok, 0, false],
      ["使うセッションが動いている", NDF.in_use, 16, true],
      ["ほかの理由で外せない", NDF.locked, 1, true],
    ])("Claude アカウント: %s", async (_name, ndf, code, left) => {
      await put(".claude/ndf/accounts/main/account.json", "{}");
      expect((await auth(["logout", "claude", "main"], ndf)).code).toBe(code);
      expect(await has(".claude/ndf/accounts/main/account.json")).toBe(left);
    });
  });
});
