import { execFile, spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { RESTART_ASK_SOURCE, versionRestartAsks } from "@nd-factory/contracts/ndf-run";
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

    describe("NDF のメジャーバージョンの違い（#3869）", () => {
      const ID = "0123456789abcdef0123456789abcdef";
      const OTHER = "f".repeat(32);
      const MARK = () => join(root, ".nd", "restart-asked");
      type Waiting = { id: string; source: string };
      type World = { installed?: string; relays: readonly object[]; waiting?: readonly Waiting[]; spawns?: boolean; language?: string };
      /** 偽の ndf で手順を打つ。待っている質問は asks.json に置き、`ask open` は渡された中身を残して質問を 1 件足し、`ask retract` は外す */
      const step = async (args: readonly string[], { installed = "13.0.1", relays, waiting, spawns = false, language }: World): Promise<{ code: number; stdout: string }> => {
        const bin = join(root, "bin");
        for (const dir of [join(root, "web"), join(root, ".nd"), bin]) await mkdir(dir, { recursive: true });
        await writeFile(join(root, ".nd", "consultation"), "  \n");
        const asks = join(root, "asks.json");
        if (waiting !== undefined) await writeFile(asks, JSON.stringify({ items: waiting }));
        if (language !== undefined) await writeFile(join(root, "language.json"), JSON.stringify({ language }));
        const rows = JSON.stringify({ items: relays }).replaceAll("<web>", join(root, "web"));
        const opened = `jq -c . >> "${root}/opened"; echo "$4" >> "${root}/opened-in"; jq -c '.items += [{id: "${ID}", source: "${RESTART_ASK_SOURCE}"}]' "${asks}" > "${asks}.new" && mv "${asks}.new" "${asks}"; echo '{"items":[{"id":"${ID}"}]}'`;
        const retracted = `echo "$3" >> "${root}/retracted"; jq -c --arg id "$3" '.items |= map(select(.id != $id))' "${asks}" > "${asks}.new" && mv "${asks}.new" "${asks}"`;
        await writeFile(
          join(bin, "ndf"),
          `#!/bin/sh\ncase "$1 $2" in\n"--version ") echo "ndf ${installed}" ;;\n"relay spawn") exit ${spawns ? 0 : 1} ;;\n"relay ls") echo '${rows}' ;;\n"ask list") cat "${asks}" ;;\n"ask open") ${opened} ;;\n"ask retract") ${retracted} ;;\n*) exit 9 ;;\nesac\n`,
          { mode: 0o755 },
        );
        const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
        const done = spawnSync("bash", [script, ...args], { env: { PATH: `${bin}:${env["PATH"] ?? ""}`, HOME: root, ND_WORK: root, ND_RELAY: root, ND_SECRETS: join(root, "none"), ND_LANGUAGE: join(root, "language.json") }, input: JSON.stringify(versionRestartAsks(12, 13)), encoding: "utf8" });
        return { code: done.status ?? -1, stdout: done.stdout };
      };
      const lines = async (name: string): Promise<string[]> => (await readFile(join(root, name), "utf8").catch(() => "")).split("\n").filter((line) => line !== "");
      const relay = (name: string, version: string | null, running = true) => ({ name, running, cwd: "<web>", ...(version === null ? {} : { version }) });

      it("butler: 立てられず、動いている中継のメジャーバージョンが今の NDF と違えば、専用の終了コードと 2 つのバージョンを返す", async () => {
        expect(await step(["butler"], { relays: [relay("session", "12.9.3")] })).toEqual({ code: 23, stdout: "version_mixed: 12 13\n" });
      });

      it.each([
        ["メジャーバージョンが同じ", [relay("session", "13.2.0")], "13.0.1"],
        ["違う中継が止まっている", [relay("session", "13.0.1"), relay("butler", "12.9.3", false)], "13.0.1"],
        ["中継のバージョンが分からない", [relay("session", null)], "13.0.1"],
        ["今の NDF のバージョンを読めない", [relay("session", "12.9.3")], ""],
      ])("butler: 立てられなくても、%sなら、ほかの失敗と同じ終了コードにする", async (_name, relays, installed) => {
        expect(await step(["butler"], { relays, installed })).toEqual({ code: 14, stdout: "" });
      });

      it("butler: メジャーバージョンが違っても、立てられれば成功を返す", async () => {
        expect(await step(["butler"], { relays: [relay("session", "12.9.3")], spawns: true })).toEqual({ code: 0, stdout: "" });
      });

      const ASK_RESTART = ["ask-restart", "12", "13"];
      const old = [relay("session", "12.9.3")];

      it("ask-restart: 理由を添えた質問を 1 件だけ出す。答えを待つ間も「再起動しない」の後も重ねず、もう一度上がったら前の質問を取り下げて出し直す", async () => {
        expect((await step(ASK_RESTART, { relays: old, waiting: [] })).code).toBe(0);
        const [asked] = (await lines("opened")).map((line) => JSON.parse(line) as { source: string; problem: string; target: { place: string } });
        expect(asked).toMatchObject({ source: RESTART_ASK_SOURCE, problem: expect.stringContaining("NDF が 12 から 13 に上がりました") as string });
        expect(await readFile(asked?.target.place ?? "", "utf8")).toBe("session: 12.9.3\nndf 13.0.1\n");
        expect(await lines(".nd/restart-asked")).toEqual([`12 13 ${ID}`]);
        // 答えを待つ間
        expect((await step(ASK_RESTART, { relays: old })).code).toBe(0);
        // 「再起動しない」と答えて、待つ質問が無くなった後
        expect((await step(ASK_RESTART, { relays: old, waiting: [] })).code).toBe(0);
        expect(await lines("opened")).toHaveLength(1);
        // さらに上がった
        expect((await step(["ask-restart", "12", "14"], { relays: old, installed: "14.0.0", waiting: [{ id: ID, source: RESTART_ASK_SOURCE }] })).code).toBe(0);
        expect(await lines("retracted")).toEqual([ID]);
        expect(await lines("opened")).toHaveLength(2);
        expect(await lines(".nd/restart-asked")).toEqual([`12 14 ${ID}`]);
      });

      it("ask-restart: 会話から頼んだ再起動の質問が答えを待っていれば、新しく出さない", async () => {
        expect((await step(ASK_RESTART, { relays: old, waiting: [{ id: OTHER, source: RESTART_ASK_SOURCE }, { id: ID, source: "ndf-ask:environment" }] })).code).toBe(0);
        expect(await lines("opened")).toEqual([]);
        expect(await lines(".nd/restart-asked")).toEqual([`12 13 ${OTHER}`]);
      });

      it.each([["ja", "ja", "このセッションを再起動しますか"], ["fr", "en", "Restart this session?"]])("ask-restart: 対話の言語が %s なら、%s の文で聞く", async (language, asked, question) => {
        await step(ASK_RESTART, { relays: old, waiting: [], language });
        expect(JSON.parse((await lines("opened"))[0] ?? "")).toMatchObject({ question });
        expect(await lines("opened-in")).toEqual([asked]);
      });

      it("butler: 再起動せずに両方が今のバージョンで動いたら、残った質問を取り下げて印を消す。片方が前のバージョンなら残す", async () => {
        await step(ASK_RESTART, { relays: old, waiting: [] });
        await step(["butler"], { relays: [relay("session", "12.9.3"), relay("butler", "13.0.1")] });
        expect(await lines("retracted")).toEqual([]);
        expect((await step(["butler"], { relays: [relay("session", "13.0.1"), relay("butler", "13.0.1")] })).code).toBe(0);
        expect(await lines("retracted")).toEqual([ID]);
        await expect(readFile(MARK())).rejects.toThrow("ENOENT");
      });

      it("start: 始め直したら、印を消す", async () => {
        await mkdir(join(root, ".nd"), { recursive: true });
        await writeFile(MARK(), `12 13 ${ID}\n`);
        await spawned();
        await expect(readFile(MARK())).rejects.toThrow("ENOENT");
      });
    });
  });
});
