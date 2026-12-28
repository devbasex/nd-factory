import { execFile, spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SES } from "./fixtures/fake-docker.ts";
import { root, useSessionRoot } from "./fixtures/session-root.ts";
import { relaySpawn, SCRIPT_TIMEOUT, type Spawned, spawned, spawnedAs } from "./fixtures/session-script.ts";

useSessionRoot();

describe("session.sh", SCRIPT_TIMEOUT, () => {
  describe("バトラー（#1446）", () => {
    const BUTLER_HEAD = "この会話はバトラーで、このセッションの承認待ちと問い合わせの依頼を捌く。";
    /** 案内を除いた引数と案内 */
    const split = ({ args }: Spawned): { rest: string[]; guide: string } => {
      const at = args.indexOf("--append-system-prompt");
      return { rest: [...args.slice(0, at), ...args.slice(at + 2)], guide: args[at + 1] ?? "" };
    };
    const BUTLER_ARGS = (cwd: string) => ["--name", "butler", "--role", "butler", "--replace", "--seat", "butler", "--if-absent", "--cwd", cwd, "--", "--permission-mode", "bypassPermissions"];

    it("start: オーガナイザーの後に、同じ clone・同じ許可のモード・セッションの案内に捌きの案内を足して、バトラーを立てる", async () => {
      const organizer = await spawned();
      const butler = (await spawnedAs("butler")) as Spawned;
      expect((await readFile(join(root, "order"), "utf8")).split("\n").filter((line) => line !== "")).toEqual(["session", "butler"]);
      expect(split(butler).rest).toEqual(BUTLER_ARGS(join(root, "web")));
      // セッションの案内（フロントの文の扱い・nd-doc など）をそのまま持ち、後ろに捌きの案内を足す
      expect(split(butler).guide.startsWith(split(organizer).guide)).toBe(true);
      for (const part of [BUTLER_HEAD, /nd-approvals answer・escalate・withdraw/, /butler-<リポジトリ名>\.md/, /session_id から ~\/\.claude\/projects\/\*\/<session_id>\.jsonl/, /ndf ask で人に問う/]) expect(split(butler).guide).toMatch(part);
      expect(split(organizer).guide).not.toContain(BUTLER_HEAD);
    });

    it.each([
      ["12.6.10", "350000"],
      ["12.7.0", "450000"],
      ["12.10.0", "450000"],
      ["", "350000"],
    ])("start: NDF の版が「%s」なら運用上限は %s。自動要約の窓を渡さない版と、版を読めないときは上げない（#1958）", async (version, limit) => {
      expect((await spawned({ version })).limit).toBe(limit);
      expect((await spawnedAs("butler"))?.limit).toBe(limit);
    });

    it("start: 前の版で起こした tmux のサーバーに 350,000 が残っていても、新しく起こす会話は 450,000 になる（#1900・#1958）", async () => {
      await writeFile(join(root, "server-limit"), "350000");
      expect((await spawned()).limit).toBe("450000");
      expect((await spawnedAs("butler"))?.limit).toBe("450000");
    });

    it("バトラーが先に立っても、後に立つオーガナイザーの運用上限は変わらない（#1900）", async () => {
      expect(await keep([organizerRow(false)])).toBe(0);
      expect((await spawned()).limit).toBe("450000");
      expect((await readFile(join(root, "order"), "utf8")).split("\n")[0]).toBe("butler");
    });

    it("secrets・start: バトラーにも、シークレットとクラウドの証明は session.sh を通して起動の環境変数だけで渡り、引数と記録に値が出ない", async () => {
      const secrets = join(root, "secrets");
      await mkdir(secrets);
      const value = "acme-secret-value-0123";
      // 置き場は session.sh の secrets が書く形（env.sh）にする
      const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
      const placed = spawnSync("bash", [script, "secrets"], { env: { PATH: env["PATH"] ?? "", ND_SECRETS: secrets }, input: JSON.stringify([{ name: "ACME_TOKEN", kind: "env", value }]) });
      expect(placed.status).toBe(0);
      await spawned({ vars: { ND_SECRETS: secrets } });
      const butler = (await spawnedAs("butler")) as Spawned;
      expect(butler.environment["ACME_TOKEN"]).toBe(value);
      expect(butler.args.join(" ")).not.toContain(value);
      expect(await readFile(join(root, ".nd", "butler.log"), "utf8")).not.toContain(value);
    });

    it("start: ミッションのセッションにも立てる。その後のハートビートでも立て直せる（#2422）", async () => {
      await spawned({ more: ["thm_01890a5d-ac96-774b-bcce-0000000000c2", "", `mission/${SES}`] });
      expect(split((await spawnedAs("butler")) as Spawned).rest).toEqual(BUTLER_ARGS(join(root, "web")));
      await rm(join(root, "butler-spawned"));
      expect(await keep([organizerRow(true)], { saved: null })).toBe(0);
      expect(await spawnedAs("butler")).not.toBeNull();
    });

    it("start: テーマの相談には立てない", async () => {
      await spawned({ more: ["thm_01890a5d-ac96-774b-bcce-0000000000c1"] });
      expect(await spawnedAs("butler")).toBeNull();
    });

    /** 偽の ndf で butler の手順を打つ。`rows` は `ndf relay ls` の行（cwd の `<web>` は主リポジトリの clone に置き換える）、`saved` は相談の控え（無ければ置かない）。終了コードを返す */
    const keep = async (rows: readonly object[], { saved = "  \n", spawn = relaySpawn() }: { saved?: string | null; spawn?: string } = {}): Promise<number> => {
      const bin = join(root, "bin");
      for (const dir of [join(root, "web"), join(root, ".nd"), bin]) await mkdir(dir, { recursive: true });
      if (saved !== null) await writeFile(join(root, ".nd", "consultation"), saved);
      await writeFile(join(bin, "ndf"), `#!/bin/sh\ncase "$1 $2" in\n"--version ") echo "ndf 12.7.0" ;;\n${spawn}\n"relay ls") echo '${JSON.stringify({ items: rows }).replaceAll("<web>", join(root, "web"))}' ;;\n*) exit 9 ;;\nesac\n`, { mode: 0o755 });
      const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
      return await new Promise((resolve) => execFile("bash", [script, "butler"], { env: { PATH: `${bin}:${env["PATH"] ?? ""}`, HOME: root, ND_WORK: root, ND_RELAY: root, ND_SECRETS: join(root, "none") } }, (error) => resolve(error === null ? 0 : Number(error.code))));
    };
    const organizerRow = (running: boolean) => ({ name: "session", running, cwd: "<web>", session_id: "0190a0b0-0000-7000-8000-0000000000d1" });

    it.each([
      ["落ちて記録だけが残っている", [organizerRow(true), { name: "butler", running: false }]],
      ["まだ立てていない（前の版で始めたセッション）", [organizerRow(true)]],
      ["オーガナイザーの会話が終わっていても", [organizerRow(false), { name: "butler", running: false }]],
    ])("butler: バトラーが%sなら、オーガナイザーの clone で立て直す", async (_name, rows) => {
      expect(await keep(rows)).toBe(0);
      const butler = (await spawnedAs("butler")) as Spawned;
      expect(split(butler).rest).toEqual(BUTLER_ARGS(join(root, "web")));
      expect(split(butler).guide).toContain(BUTLER_HEAD);
      expect(butler.limit).toBe("450000");
      expect(await spawnedAs("session")).toBeNull();
    });

    it.each([
      ["バトラーが動いている", [organizerRow(true), { name: "butler", running: true }], "  \n"],
      ["相談", [organizerRow(true)], "thm_01890a5d-ac96-774b-bcce-0000000000c1 yes \n"],
      ["始める前（相談かの控えが無い）", [organizerRow(true)], null],
      ["オーガナイザーをまだ立てていない", [], "  \n"],
    ])("butler: %sなら、何も起こさない", async (_name, rows, saved) => {
      expect(await keep(rows, { saved })).toBe(0);
      expect(await spawnedAs("butler")).toBeNull();
    });

    it("butler: 立てられなければ失敗を返す（nd ランタイムが続けての失敗を数える）", async () => {
      expect(await keep([organizerRow(true)], { spawn: `"relay spawn") echo '{"status":"stopped"}'; exit 1 ;;` })).toBe(14);
    });
  });
});
