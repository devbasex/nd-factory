import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { scriptPlaces } from "./fixtures/container-files.ts";
import { root, useSessionRoot } from "./fixtures/session-root.ts";
import { SCRIPT_TIMEOUT, talkGuide } from "./fixtures/session-script.ts";

// コンテナの中の、コネクタの証明の置き場と、会話への登録（docs/nd-factory/connectors.md の「コネクタの中継」。#3117）

useSessionRoot();

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const RELAY = "https://relay.example.com/";

describe("session.sh: コネクタ", SCRIPT_TIMEOUT, () => {
  const run = async (file: string, args: readonly string[], input = ""): Promise<string> =>
    await new Promise((resolve, reject) => {
      const child = execFile(file, args, { env: { PATH: env["PATH"] ?? "", HOME: root, ...scriptPlaces(root), ND_WORK: root, ND_SECRETS: join(root, "secrets"), ND_CLAUDE_REAL: join(root, "claude-real") } }, (error, stdout) => (error === null ? resolve(stdout) : reject(error)));
      child.stdin?.on("error", () => undefined); // 入力を読まずに終わった子の EPIPE は終了コードで見る
      child.stdin?.end(input);
    });
  const write = async (proof: string) => await run("bash", [SCRIPT, "connector", "write"], JSON.stringify({ proof, relay_url: RELAY }));
  /** 入口が本物の claude に渡した引数 */
  const launched = async (args: readonly string[]) => (await run("bash", [SCRIPT, "claude", "claude", ...args])).split("\0").slice(0, -1);
  const talk = async () => ["--append-system-prompt", await talkGuide(), "--resume", "x", "続ける"];
  const registered = () => join(root, "secrets", "connector", "mcp.json");

  beforeEach(async () => {
    await mkdir(join(root, "secrets"));
    await writeFile(join(root, "claude-real"), "#!/bin/bash\nprintf '%s\\0' \"$@\"\n", { mode: 0o755 });
  });

  it("証明と登録の形を持ち主だけが読めるように置き、差し替えても登録は変わらず、headersHelper が今の証明を出す。消すと何も残らない", async () => {
    await write("acme-proof-1");
    const before = await readFile(registered(), "utf8");
    const { mcpServers } = JSON.parse(before) as { mcpServers: Record<string, { type: string; url: string; headersHelper: string }> };
    expect(Object.keys(mcpServers)).toEqual(["connectors"]);
    const { headersHelper, ...server } = mcpServers["connectors"] as { type: string; url: string; headersHelper: string };
    expect(server).toEqual({ type: "http", url: RELAY });
    expect(before).not.toContain("acme-proof-1");
    expect(JSON.parse(await run("sh", ["-c", headersHelper]))).toEqual({ Authorization: "Bearer acme-proof-1" });
    expect((await stat(join(root, "secrets", "connector", "proof"))).mode & 0o777).toBe(0o600);

    await write("acme-proof-2");
    expect([await readFile(registered(), "utf8"), JSON.parse(await run("sh", ["-c", headersHelper]))]).toEqual([before, { Authorization: "Bearer acme-proof-2" }]);
    await run("bash", [SCRIPT, "connector", "remove"]);
    expect(await readdir(join(root, "secrets"))).toEqual([]);
  });

  it("人と話す会話には、起動のたびに 1 つだけ登録し、共有する claude.json とアカウントの置き場には何も書かない", async () => {
    const shared = JSON.stringify({ mcpServers: {} });
    await writeFile(join(root, ".claude.json"), shared);
    await write("acme-proof-1");
    for (let n = 0; n < 2; n += 1) {
      const args = await launched(await talk());
      expect(args.filter((arg) => arg.startsWith("--mcp-config"))).toEqual([`--mcp-config=${registered()}`]);
      expect(args.slice(-3)).toEqual(["--resume", "x", "続ける"]);
    }
    expect(await readFile(join(root, ".claude.json"), "utf8")).toBe(shared);
    expect(await readdir(root)).not.toContain(".claude");
  });

  it("ndf run のワーカーには登録しない。証明の置き場が無ければ（トグルが Off）、会話にも登録しない", async () => {
    await write("acme-proof-1");
    const worker = ["-p", "--append-system-prompt", "あなたは、渡された作業場所の中だけでコードを書く開発者です。", "--permission-mode", "acceptEdits", "--tools", "Read,Bash", "直す"];
    expect((await launched(worker)).filter((arg) => arg.includes("mcp"))).toEqual([]);
    await run("bash", [SCRIPT, "connector", "remove"]);
    expect((await launched(await talk())).filter((arg) => arg.includes("mcp"))).toEqual([]);
  });
});
