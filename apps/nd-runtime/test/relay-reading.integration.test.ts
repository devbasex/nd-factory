import { spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readRelay } from "../src/approval-triages.ts";
import { createCommandRunner } from "../src/command.ts";
import { RELAY_ROOT } from "../src/collect.ts";
import type { SessionPlace } from "../src/session-approvals.ts";

// コンテナの中で打つ本物の sh が、共有の場所の依頼と、待っている質問と承認の印を出すか（#2289）。NDF の置き場は作り物

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001" as SessionPlace["container_id"];
const REQUEST_ID = "01890a5d-ac96-474b-8cce-000000000001";
let root: string;
let ndf: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-relay-reading-")));
  ndf = join(root, "state", "ndf");
  await mkdir(join(ndf, "ask"), { recursive: true });
  await mkdir(join(ndf, "queue", "history"), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const read = async () => {
  const sh = createCommandRunner("sh", { PATH: process.env["PATH"], HOME: root, NDF_STATE_HOME: join(root, "state") });
  // 共有の場所の根だけを、一時のディレクトリに替える
  return await readRelay({ container_id: SESSION, run: () => (args, opts) => sh(args.map((arg) => arg.replace(RELAY_ROOT, join(root, "relay"))), opts) });
};
const ask = async (id: string) => {
  await mkdir(join(ndf, "ask", id));
  await writeFile(join(ndf, "ask", id, "question.json"), "{}");
};

describe("コンテナの中の共有の場所と印を読む sh", () => {
  it("どの置き場の依頼も読み、結果のあるものは読まない", async () => {
    for (const dir of ["triages", "storage"]) await mkdir(join(root, "relay", SESSION, dir), { recursive: true });
    await writeFile(join(root, "relay", SESSION, "triages", `${REQUEST_ID}.request`), '{"a":"改行\\n%s"}');
    await writeFile(join(root, "relay", SESSION, "storage", `${REQUEST_ID}.request`), "{}");
    await writeFile(join(root, "relay", SESSION, "storage", `${REQUEST_ID}.result`), "{}");
    expect((await read()).requests).toEqual(new Map([["triages", new Map([[REQUEST_ID, '{"a":"改行\\n%s"}']])]]));
  });

  it("質問が増えたとき・形を直して人へ出したとき・片付いたときに、印が変わる。変わらない間と、片付いた後の受け取りでは変わらない", async () => {
    const empty = (await read()).mark;
    expect(empty).not.toBeNull();
    await ask("a");
    const asked = (await read()).mark;
    expect(asked).not.toBe(empty);
    expect((await read()).mark).toBe(asked);
    await writeFile(join(ndf, "ask", "a", "forwarded.json"), "{}");
    expect((await read()).mark).not.toBe(asked);
    await writeFile(join(ndf, "ask", "a", "settled.json"), "{}");
    expect((await read()).mark).toBe(empty);
    await writeFile(join(ndf, "ask", "a", "received.json"), "{}");
    expect((await read()).mark).toBe(empty);
  });

  it("スーパーバイザーの計画の履歴が増えたときに、印が変わる", async () => {
    const history = join(ndf, "queue", "history", "2026-12-24.jsonl");
    await writeFile(history, "{}\n");
    const before = (await read()).mark;
    await appendFile(history, "{}\n");
    expect((await read()).mark).not.toBe(before);
  });

  it("`ndf run` のプロセスが始まったときと終わったときに、印が変わる。状態を読む `ndf run --status` では変わらない", async () => {
    const start = async (...args: string[]) => {
      const child = spawn(process.execPath, ["-e", "process.stdout.write('.'); setInterval(() => {}, 1000)", join(root, "src"), "run", ...args], { stdio: ["ignore", "pipe", "ignore"] });
      await new Promise((resolve) => child.stdout.once("data", resolve));
      return async () => {
        const closed = new Promise((resolve) => child.once("close", resolve));
        child.kill();
        await closed;
      };
    };
    const before = (await read()).mark;
    const stopStatus = await start("--status");
    expect((await read()).mark).toBe(before);
    await stopStatus();
    const stopRun = await start("2289");
    expect((await read()).mark).not.toBe(before);
    await stopRun();
    expect((await read()).mark).toBe(before);
  });
});
