import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { agentMarkOf, inputMark } from "@nd-factory/contracts/hook-notice";
import { REPORT_LEAD, REPORT_NOTE, REPORT_STATE } from "@nd-factory/contracts/problem-report";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import type { Io } from "../src/io.ts";
import { ndReportIssueCommand } from "../src/report-issue.ts";

// 伝えられた問題を起票する前の検査（docs/nd-factory/problem-report.md の「公開のリポジトリへの起票」）

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
const TALK = "11111111-2222-4333-8444-555555555555";
const BEFORE = "11111111-2222-4333-8444-666666666666";
const REPO = "acme/factory";
const URL = `https://github.com/${REPO}/issues/7`;
const TITLE = "設定のページが読み込めない";
// 案内が載せてよいとする、公開のコードの語だけの文
const CLEAN = "## 起きること\n\n`/p/:projectId/settings` を開くと projects.get が 503（unavailable）で失敗する。\nフロントのバージョンは 2026.12.27-0110+0123456789ab\n";
const SAID = "きのうの夕方から見積もりのページが開かなくて、お客さまへの連絡が止まっています";
const PASTED = "請求書の宛名がひとつ前の取引先のまま残っていて、直しても元に戻ってしまう";
const QUEUED = "ついでに在庫の一覧の並び順も、入荷した日の新しい順に変わらないか見てほしい";
const EARLIER = "先週から倉庫の担当の人が、朝いちばんに毎回必ずサインインし直しています";
const STATE = `${REPORT_STATE} {"at":"2026-12-27T03:08:30Z","page":{"route":"/p/:projectId/settings"},"versions":{"web":"2026.12.27-0110+0123456789ab"}}`;

const notice = (text: string) => `<task-notification>\n<summary>x</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "nd": ${text}\n\n</system-reminder>`;
const user = (content: unknown, more: object = {}) => JSON.stringify({ type: "user", message: { role: "user", content }, ...more });

let root: string;
let relayRoot: string;
let transcript: string;
let project: object;
let numbers: object;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-report-issue-"));
  relayRoot = join(root, "relay");
  const dir = join(relayRoot, SESSION);
  const logs = join(dir, "projects", "-work-web");
  transcript = join(logs, `${TALK}.jsonl`);
  await mkdir(join(root, ".config", "nd-relay"), { recursive: true });
  await writeFile(join(root, ".config", "nd-relay", "container-id"), SESSION);
  await mkdir(join(dir, "sessions"), { recursive: true });
  await mkdir(logs, { recursive: true });
  await writeFile(
    join(dir, "sessions", `${TALK}.json`),
    JSON.stringify({ session_id: TALK, name: "web", role: "organizer", started_at: "2026-01-02T03:04:05.000Z", container_id: SESSION, transcript_path: transcript, continues: [BEFORE] }),
  );
  await writeFile(join(logs, `${BEFORE}.jsonl`), `${user(EARLIER)}\n`);
  await writeFile(
    transcript,
    [
      user(notice(`${inputMark("ops", undefined)}\n${REPORT_LEAD}\n${SAID}\n\n${REPORT_NOTE}\n${STATE}`)),
      user([{ type: "text", text: PASTED }]),
      JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt: QUEUED } }),
      user(notice(`${agentMarkOf("会話に対処を頼む", "ops")}\nキューの失敗の理由を調べて、流し直すか起票してください`)),
      user("プラグインの説明はこのファイルのとおりに読んで進めてください", { isMeta: true }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "設定のページの読み込みが続けて失敗していると分かりました" }] } }),
    ].join("\n"),
  );
  project = {
    name: "みどり商店",
    consultation: false,
    repositories: [{ github_repo: "acme/web", primary: true }, { github_repo: REPO, primary: false }],
    secrets: [{ name: "PAYMENT_KEY", kind: "env", description: null }],
    clouds: [],
  };
  numbers = { short_id: 4, sessions: [{ short_id: 12, name: "年末の締め", repository: "other/ledger", branch: null, state: "running" }] };
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const ok = (stdout: string): CommandResult => ({ code: 0, stdout: `${stdout}\n`, stderr: "" });

/** コマンドを 1 回打つ。`created` は、GitHub へ出した起票の要求の本文 */
async function report(body: string, opts: { args?: string[]; title?: string; visibility?: CommandResult; env?: NodeJS.ProcessEnv } = {}) {
  await writeFile(join(root, "project.json"), JSON.stringify(project));
  await writeFile(join(root, "numbers.json"), JSON.stringify(numbers));
  const created: unknown[] = [];
  const gh: CommandRunner = async (args, options) => {
    if (!args.includes("POST")) return opts.visibility ?? ok("public");
    created.push(JSON.parse(options?.input ?? ""));
    return ok(URL);
  };
  const out: string[] = [];
  const err: string[] = [];
  const io = { home: root, env: { CLAUDE_CODE_SESSION_ID: TALK, ...opts.env }, stdin: Readable.from([Buffer.from(body)]), out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as unknown as Io;
  const code = await ndReportIssueCommand(opts.args ?? ["--repo", REPO, "--title", opts.title ?? TITLE], io, { relayRoot, gh, projectFile: join(root, "project.json"), numbersFile: join(root, "numbers.json") });
  return { code, created, out: out.join("\n"), err: err.join("\n") };
}

describe("公開のリポジトリへの起票", () => {
  it("伏せた文は、検査したタイトルと本文のまま起票し、URL を出す", async () => {
    expect(await report(CLEAN)).toEqual({ code: 0, created: [{ title: TITLE, body: CLEAN }], out: URL, err: "" });
  });

  it.each([
    ["フロントから送った文の写し", SAID, "会話の中身"],
    ["空白と改行を変えた写し", `${SAID.slice(0, 12)}\n  ${SAID.slice(12, 24)}`, "会話の中身"],
    ["端末で打った文の写し", PASTED.slice(3, 25), "会話の中身"],
    ["応答の途中に打った文の写し", QUEUED.slice(0, 20), "会話の中身"],
    ["切り替える前の会話の文の写し", EARLIER, "会話の中身"],
    ["プロジェクトの名前", "みどり商店で起きる", "プロジェクトの名前"],
    ["ほかのリポジトリの名前", "Acme/Web の設定", "ほかのリポジトリの名前"],
    ["ほかのリポジトリの、持ち主を除いた名前", "`web` の設定", "ほかのリポジトリの名前"],
    ["ほかのセッションのリポジトリの名前", "ledger の設定", "ほかのリポジトリの名前"],
    ["セッションの名前", "年末の締めで起きる", "セッションの名前"],
    ["セッションの番号", "S12 で起きる", "セッションの番号"],
    ["このセッションの番号", "S4 で起きる", "セッションの番号"],
    ["シークレットの名前", "PAYMENT_KEY が無い", "シークレットの名前"],
    ["写しに載らないシークレットの名前", "LATE_KEY が無い", "シークレットの名前"],
    ["シークレットの値", `ghp_${"a".repeat(36)}`, "シークレットの値の形（github_personal_token）"],
    ["メールアドレス", "ops@example.com に届かない", "メールアドレス"],
    ["ホームのパス", "/home/taro/web で起きる", "ホームのパス"],
    ["フロントの状態の行", STATE, "フロントの状態の行"],
    ["nd-factory の ID", `${SESSION} で起きる`, "nd-factory の ID"],
  ])("%s があれば、起票の要求を 1 度も出さず、種類と行の番号だけを出す", async (_, leak, kind) => {
    const env = { ND_SECRET_NAMES: "PAYMENT_KEY LATE_KEY" };
    const inBody = await report(`${CLEAN}${leak}\n`, { env });
    expect(inBody).toMatchObject({ code: 1, created: [], out: "" });
    expect(inBody.err).toContain(`本文の 5 行目: ${kind}`);
    expect(inBody.err).not.toContain(leak);
    const inTitle = await report(CLEAN, { title: leak, env });
    expect(inTitle).toMatchObject({ code: 1, created: [] });
    expect(inTitle.err).toContain(`タイトル: ${kind}`);
  });

  it("20 字に満たない同じ所・仕組みが組んだ文・AI の文・英数字の語の途中では止めない", async () => {
    const body = `${SAID.slice(0, 19)}\nキューの失敗の理由を調べて、流し直すか起票してください\nプラグインの説明はこのファイルのとおりに読んで進めてください\n設定のページの読み込みが続けて失敗していると分かりました\nwebhook と S120\n`;
    expect(await report(body)).toMatchObject({ code: 0, created: [{ body }] });
  });

  it("起票先の名前に含まれる語と、起票先の Issue の URL は当てない。起票先の名前で始まるほかのリポジトリは当てる", async () => {
    project = { ...project, name: "factory", repositories: [{ github_repo: REPO, primary: true }, { github_repo: "acme/factory-ops", primary: false }] };
    await writeFile(transcript, user(`${URL} を見てください`));
    expect(await report(`${CLEAN}factory の ${URL} と同じ`)).toMatchObject({ code: 0 });
    expect(await report(`${CLEAN}acme/factory-ops で起きる`)).toMatchObject({ code: 1, created: [] });
  });

  it.each([
    ["プロジェクトの設定の写し", () => { project = {}; }],
    ["セッションの一覧", () => { numbers = {}; }],
    ["この会話の記録", async () => await rm(transcript)],
    ["この会話の記録", async () => await rm(transcript.replace(TALK, BEFORE))],
  ])("%s を読めなければ、当たる所が無くても起票しない", async (name, breakIt) => {
    await breakIt();
    const { code, created, err } = await report(CLEAN);
    expect({ code, created }).toEqual({ code: 1, created: [] });
    expect(err).toContain(name);
  });

  it("壊れた行があっても、その行の文を見逃さない", async () => {
    await writeFile(transcript, user(SAID).slice(0, -2));
    expect(await report(SAID)).toMatchObject({ code: 1, created: [] });
  });
});

describe("公開かの見分け", () => {
  it.each([
    ["聞けなかった", { code: 1, stdout: "", stderr: "HTTP 502" }],
    ["組織の中へ公開", ok("internal")],
    ["知らない答え", ok("")],
  ])("%sときは、公開として検査する", async (_, visibility) => {
    expect(await report(SAID, { visibility })).toMatchObject({ code: 1, created: [] });
  });

  it("非公開なら、名前と会話の文があっても起票し、シークレットの値だけを止める。一覧は要らない", async () => {
    const visibility = ok("private");
    project = {};
    expect(await report(SAID, { visibility })).toMatchObject({ code: 0, created: [{ body: SAID }] });
    expect(await report(`ghp_${"a".repeat(36)}`, { visibility })).toMatchObject({ code: 1, created: [] });
  });
});

describe("--check と引数", () => {
  it("--check は、同じ検査だけを行い、当たらなくても起票しない", async () => {
    const args = ["--check", "--repo", REPO];
    expect(await report(CLEAN, { args })).toMatchObject({ code: 0, created: [], err: "" });
    expect(await report(SAID, { args })).toMatchObject({ code: 1, created: [] });
  });

  it.each([[[]], [["--repo", "factory", "--title", TITLE]], [["--repo", REPO]], [["--repo", REPO, "--title", TITLE, "--body", "x"]]])("引数が足りないか誤っていれば、起票しない: %j", async (args) => {
    expect(await report(CLEAN, { args })).toMatchObject({ code: 2, created: [] });
  });
});
