import { WAKE_LINE } from "@nd-factory/contracts/hook-notice";
import type { MachineInput } from "@nd-factory/contracts/machine-endpoint";
import { heldInput } from "@nd-factory/contracts/rows/local";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import { closeSessionMessages } from "../src/messages.ts";
import { addContainerSession, fakeDocker, makeContainer } from "./fixtures/collector.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";
import { jsonlLine } from "./fixtures/sessions.ts";

// 文を受け取れない会話を起こしてから文を渡すまでの、通しの動き（#3633）。端末の手順の終了コードごとの扱いは input-wakes.test.ts と terminal.test.ts で確かめる

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const TEXT = "見本の依頼 ACME_TOKEN";
const INPUT: MachineInput = { input_id: "inp_0190a0b0-0000-7000-8000-000000000001", container_id: SES, session_id: "w-org", question_id: null, answers: [TEXT], state: "pending" };
const RULE = "─".repeat(40);

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

/** 待つ hook が終わった会話のあるセッション。`draft` の間は端末に書きかけがある。起こす行を打つと `onWake` が動く */
async function begin(onWake: (dir: string) => Promise<void>, draft = "") {
  const harness = await createHarness();
  h = harness;
  const volume = join(harness.root, "nd-relay");
  await mkdir(volume, { recursive: true });
  const { dir } = await makeContainer(volume, SES, { dockerId: "d9" });
  await addContainerSession({ id: SES, dir, projects: join(dir, "projects") }, "w-org", { content: jsonlLine(1), process: { pid: 4242, started: "100" } });
  const file = (kind: string): string => join(dir, "messages", `w-org.${kind}`);
  await mkdir(join(dir, "messages"), { recursive: true });
  await writeFile(file("idle"), "1");
  // 待つ hook は、24 時間で自分の印を消して終わる
  await closeSessionMessages(dir, "w-org");
  const terminal = { draft };
  /** 端末の手順に渡した引数（起こす行を打った回だけ） */
  const typed: (readonly string[])[] = [];
  const sessionDocker: CommandRunner = async (args) => {
    const answer = (code: number, stdout = "") => ({ code, stdout, stderr: "" });
    if (args[0] === "version") return answer(0, "29.0.0");
    if (args[0] === "ps") return answer(0, `${SES} running`);
    if (!args.includes(WAKE_LINE)) return answer(1);
    if (existsSync(file("idle")) || existsSync(file("busy"))) return answer(10);
    if (args.at(-1) !== "wake") return answer(11);
    if (terminal.draft !== "") return answer(13, [RULE, `❯\u00a0${terminal.draft}`, RULE].join("\n"));
    typed.push(args);
    await onWake(dir);
    return answer(0);
  };
  harness.server.inputs = [INPUT];
  const docker = fakeDocker(volume, { ps: ["d9 running"] });
  harness.start({ collector: createCollectorContext(docker.run, {}, join(harness.dir, "nd-runtime.mjs")), sessionDocker });
  const logs = (name: string) => harness.io.err.map((line) => JSON.parse(line) as Record<string, unknown>).filter(({ msg }) => msg === name);
  /** hook の代わり。置いた文を受け取り、会話ログに載せる */
  const take = async (): Promise<string> => {
    const { text } = JSON.parse(await readFile(file("message"), "utf8")) as { text: string };
    await rename(file("message"), file("handed"));
    const { path } = JSON.parse(await readFile(file("log"), "utf8")) as { path: string };
    await appendFile(path, `${JSON.stringify({ type: "user", message: { role: "user", content: `<system-reminder>\nStop hook blocking error from command "UserPromptSubmit": ${text}\n</system-reminder>` } })}\n`);
    return text;
  };
  return { harness, dir, file, terminal, typed, logs, take };
}
const startsWork = async (dir: string): Promise<void> => await writeFile(join(dir, "messages", "w-org.busy"), "1");

describe("runCommand: 文を受け取れない会話を起こす", () => {
  it("待つ hook が 24 時間で終わった会話へ、起こす行 → 文の順で 1 回だけ渡す。端末へ依頼の文は渡さない", async () => {
    const s = await begin(startsWork);
    await s.harness.runUntil(() => existsSync(s.file("message")));
    expect(s.typed).toHaveLength(1);
    expect(await s.take()).toContain(TEXT);
    await s.harness.runUntil(() => s.harness.server.inputs.length === 0);
    await s.harness.runFor(10_000);
    expect(s.harness.server.inputResults).toEqual([
      { input_id: INPUT.input_id, state: "pending", held: heldInput("conversation_waking") },
      { input_id: INPUT.input_id, state: "claimed" },
      { input_id: INPUT.input_id, state: "delivered" },
    ]);
    expect(existsSync(s.file("message"))).toBe(false);
    expect(JSON.stringify(s.typed)).not.toContain("ACME_TOKEN");
    expect(s.logs("conversation_woken")).toMatchObject([{ session_id: SES, conversation_id: "w-org" }]);
    expect(s.harness.io.err.join("\n")).not.toContain("ACME_TOKEN");
    expect(s.harness.server.invalid).toBe(0);
  });

  it("書きかけがある間は理由を 1 回だけ知らせて待たせ、無くなったら起こして渡す。端末の表示はログに残さない", async () => {
    const s = await begin(startsWork, "人の書きかけ");
    await s.harness.runFor(120_000, 5_000);
    expect(s.harness.server.inputResults).toEqual([{ input_id: INPUT.input_id, state: "pending", held: heldInput("terminal_draft") }]);
    expect(s.logs("conversation_wake_held")).toMatchObject([{ session_id: SES, conversation_id: "w-org", reason: "terminal_draft" }]);
    s.terminal.draft = "";
    await s.harness.runUntil(() => existsSync(s.file("message")));
    expect(s.harness.server.inputResults.at(-1)).toMatchObject({ state: "claimed" });
    expect(s.harness.io.err.join("\n")).not.toContain("人の書きかけ");
  });

  it("起こした直後に会話が終わっても、文を置いたままにせず、また起きたときに 1 回だけ渡す", async () => {
    let woken = 0;
    const s = await begin(async (dir) => {
      woken += 1;
      if (woken > 1) await startsWork(dir);
    });
    // 動き出した印を nd ランタイムが見て claimed を記した直後に、会話が印を消して終わる
    await s.harness.runUntil(() => s.typed.length === 1);
    await writeFile(s.file("busy"), "1");
    await s.harness.runUntil(() => s.harness.server.inputResults.some(({ state }) => state === "claimed"));
    await rm(s.file("busy"), { force: true });
    await rm(s.file("message"), { force: true });
    await s.harness.runUntil(() => s.typed.length === 2 && existsSync(s.file("message")));
    await s.take();
    await s.harness.runUntil(() => s.harness.server.inputs.length === 0);
    await s.harness.runFor(10_000);
    const states = s.harness.server.inputResults.map(({ state }) => state);
    expect(states.filter((state) => state === "delivered")).toHaveLength(1);
    expect(states).not.toContain("failed");
    expect(existsSync(s.file("message"))).toBe(false);
  });

  it("起こした直後に nd ランタイムが起き直しても、同じ文を 1 回だけ渡す", async () => {
    const s = await begin(async () => undefined);
    await s.harness.runUntil(() => s.typed.length === 1);
    await s.harness.stop();
    await writeFile(s.file("busy"), "1");
    s.harness.start({ collector: createCollectorContext(fakeDocker(join(s.harness.root, "nd-relay"), { ps: ["d9 running"] }).run, {}, join(s.harness.dir, "nd-runtime.mjs")) });
    await s.harness.runUntil(() => existsSync(s.file("message")));
    await s.take();
    await s.harness.runUntil(() => s.harness.server.inputs.length === 0);
    await s.harness.runFor(10_000);
    expect(s.harness.server.inputResults.filter(({ state }) => state === "delivered")).toHaveLength(1);
    expect(existsSync(s.file("message"))).toBe(false);
  });

  it("起こしても動き出さなければ、理由を結果と診断のログの両方に残す", async () => {
    const s = await begin(async () => undefined);
    await s.harness.runUntil(() => s.harness.server.inputs.length === 0);
    await s.harness.settle();
    expect(s.harness.server.inputResults.at(-1)).toEqual({ input_id: INPUT.input_id, state: "failed", failure: "not_delivered", cause: "wake_no_response" });
    expect(s.logs("message_not_delivered")).toMatchObject([{ session_id: SES, conversation_id: "w-org", reason: "wake_no_response" }]);
    expect(s.typed).toHaveLength(1);
  });
});
