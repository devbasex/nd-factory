import { inputMark } from "@nd-factory/contracts/hook-notice";
import { secretsNoticeText } from "@nd-factory/contracts/secrets-notice";
import { describe, expect, it } from "vitest";
import { lastHumanOf } from "../../src/screens/local/chunks.ts";
import { classifyLine } from "../../src/transcript/classify.ts";
import { foldEntries } from "../../src/transcript/fold.ts";
import { lastHumanUtterance } from "../../src/transcript/subagent.ts";
import { sourceLine, sourceLines } from "./fixture.ts";

// 裏の作業の行（<task-notification> の行）の見分けと読み方（#768）。行の形は Claude Code 2.1 系の写しで、値は作り物

const IDS = "<task-id>b0001</task-id>\n<tool-use-id>toolu_0001</tool-use-id>\n<output-file>/tmp/acme/b0001.output</output-file>";
const wrap = (body: string) => `<task-notification>\n${body}\n</task-notification>`;
const command = wrap(`${IDS}\n<status>completed</status>\n<summary>Background command "見本の試験を流す" completed (exit code 0)</summary>`);
const line = (content: string, origin?: string) =>
  JSON.stringify({ type: "user", uuid: `u-${content.length}`, ...(origin ? { origin: { kind: origin } } : {}), message: { role: "user", content } });
const entryOf = (content: string, origin?: string) => classifyLine(sourceLine(line(content, origin)));
const notice = (body: string) => entryOf(wrap(body), "task-notification");

describe("裏の作業の行の読み方", () => {
  it("裏のコマンドの終了は、状態と作業の名前になる", () => {
    expect(entryOf(command, "task-notification")).toMatchObject({
      kind: "task_notice",
      status: "done",
      name: "見本の試験を流す",
      summary: 'Background command "見本の試験を流す" completed (exit code 0)',
      body: null,
    });
  });

  it("サブエージェントの終了は、result だけを本文に持ち、note と usage を持たない", () => {
    const entry = notice(
      `${IDS}\n<status>completed</status>\n<summary>Agent "見本の調査" finished</summary>\n<note>見本の注記</note>\n<result># 報告\n\n\`acme run &lt;名前&gt;\` と A &amp;&amp; B</result>\n<usage><subagent_tokens>52478</subagent_tokens></usage>`,
    );
    expect(entry).toMatchObject({ kind: "task_notice", status: "done", name: "見本の調査", body: "# 報告\n\n`acme run <名前>` と A && B" });
    expect(JSON.stringify(entry)).not.toMatch(/注記|52478|b0001|toolu_/);
  });

  it("見張りの途中の知らせは、status が無く、event を本文に持つ", () => {
    expect(notice('<task-id>b0001</task-id>\n<summary>Monitor event: "見本の見張り"</summary>\n<event>3 件目が終わった</event>\n見本の案内の文')).toMatchObject({
      kind: "task_notice",
      status: "progress",
      name: 'Monitor event: "見本の見張り"',
      body: "3 件目が終わった",
    });
  });

  it.each([
    ["failed", "failed"],
    ["stopped", "stopped"],
    ["killed", "stopped"],
    ["future-status", "progress"],
  ])("status の %s は %s になる", (status, expected) => {
    expect(notice(`${IDS}\n<status>${status}</status>\n<summary>見本</summary>`)).toMatchObject({ kind: "task_notice", status: expected });
  });

  it("作業の名前の中の引用符と、直された < を元に戻す", () => {
    expect(notice('<status>failed</status>\n<summary>Background command "grep "a" &lt;b&gt; &amp;lt;" failed with exit code 1</summary>')).toMatchObject({ name: 'grep "a" <b> &lt;' });
  });

  it.each([
    ["summary の閉じるタグが無い", "<task-notification>\n<task-id>b0001</task-id>\n<summary>見本の要約\n</task-notification>", { name: "見本の要約", body: null }],
    ["全体の閉じるタグが無い", "<task-notification>\n<task-id>b0001</task-id>\n<summary>見本の要約", { name: "見本の要約", body: null }],
    ["result の閉じるタグが無い", wrap("<summary>見本の要約</summary>\n<result>途中まで"), { name: "見本の要約", body: "途中まで" }],
    ["知らないタグがある", wrap("<future>値</future>\n<summary>見本の要約</summary>\n<future-2>値</future-2>"), { name: "見本の要約", body: null }],
    ["summary が無い", wrap("<future>値</future>"), { name: "", body: null }],
    ["空", "<task-notification>", { name: "", body: null }],
  ])("形の崩れた通知（%s）も、タグを出さない知らせになる", (_, content, expected) => {
    expect(entryOf(content, "task-notification")).toMatchObject({ kind: "task_notice", ...expected });
  });
});

describe("裏の作業の行と人の発言の見分け", () => {
  it("origin が人の行は、通知を貼り付けただけでも人の発言のまま", () => {
    expect(entryOf(command, "human")).toMatchObject({ kind: "human", text: command });
    const hook = '<task-notification>\n<summary>見本</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "x": （nd-factory のフロントから送った）\n見本\n</system-reminder>';
    const pasted = entryOf(hook, "human");
    expect(pasted).toMatchObject({ kind: "human", text: hook });
    expect(pasted).not.toHaveProperty("fromScreen");
  });

  it("origin が通知の hook の知らせは、今までどおりフロントから送った文だけの発言になる", () => {
    const hook = '<task-notification>\n<summary>見本</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "x": （nd-factory のフロントから送った）\n見本の文\n</system-reminder>';
    expect(entryOf(hook, "task-notification")).toMatchObject({ kind: "human", text: "見本の文", fromScreen: true });
  });

  it("origin の無い古い行は、通知だけでできた文なら知らせにする", () => {
    expect(entryOf(command)).toMatchObject({ kind: "task_notice", status: "done" });
    expect(entryOf(`${command}\n<system-reminder>\n見本の案内\n</system-reminder>`)).toMatchObject({ kind: "task_notice" });
    expect(entryOf("<task-notification>\n<task-id>b0001</task-id>\n<summary>見本")).toMatchObject({ kind: "task_notice", name: "見本" });
  });

  it.each([
    ["文の途中に書いた", "見本: <task-notification> がフロントに出ます"],
    ["頭に書いた", "<task-notification> がフロントに出ます"],
    ["貼り付けた後に文を続けた", `${command}\nこれは何ですか`],
    ["文の後に貼り付けた", `これは何ですか\n${command}`],
  ])("origin の無い古い行で、人が%s発言は人の発言のまま", (_, text) => {
    expect(entryOf(text)).toMatchObject({ kind: "human", text });
  });

  it("最後の人の発言に、知らせを数えない", () => {
    const units = foldEntries(sourceLines([line("見本: 本当の発言", "human"), line(command, "task-notification")]).map(classifyLine));
    expect(units.map((unit) => unit.kind)).toEqual(["human", "task_notice"]);
    expect(lastHumanUtterance(units)).toBe("見本: 本当の発言");
  });

  it("左の一覧の行の説明（端末の写しの最後の人の発言）に、知らせを使わない", () => {
    const rowsOf = (lines: readonly string[]): Parameters<typeof lastHumanOf>[0] => {
      const bytes = Buffer.from(lines.map((text) => `${text}\n`).join(""));
      return [{ seq: 1, file_id: "0123456789abcdef-0", offset: 0, length: bytes.length, body: bytes.toString("base64"), gap: false, gap_reason: null, read_at: "2026-01-02T00:00:00.000Z" }];
    };
    expect(lastHumanOf(rowsOf([line("見本: 本当の発言", "human"), line(command, "task-notification")]))).toBe("見本: 本当の発言");
    expect(lastHumanOf(rowsOf([line(command, "task-notification")]))).toBeNull();
    // シークレットを渡した知らせも数えない（#2032）
    const given = `<task-notification>\n<summary>見本</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "x": ${inputMark(null, "secrets_given")}\n${secretsNoticeText([{ name: "ACME_TOKEN", kind: "env", again: false }], [])}\n</system-reminder>`;
    expect(lastHumanOf(rowsOf([line("見本: 本当の発言", "human"), line(given, "task-notification")]))).toBe("見本: 本当の発言");
  });
});
