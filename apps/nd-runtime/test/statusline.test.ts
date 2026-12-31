import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hookCommand } from "../src/hook.ts";
import type { ExecResult } from "../src/io.ts";
import { main } from "../src/main.ts";
import { statusLineText } from "../src/statusline.ts";
import { hookPlaces } from "./fixtures/container-files.ts";
import { fakeIo, type FakeIo } from "./support.ts";

// Claude Code の statusLine の入力から、契約の形のファイルと端末の 1 行ができること（#772）

const SESSION = "0190a0b0-0000-7000-8000-00000000000c";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** Claude Code が statusLine に渡す JSON の見本 */
const sample = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  hook_event_name: "Status",
  session_id: SESSION,
  transcript_path: "/work/.nd/home/.claude/projects/-work-app/x.jsonl",
  cwd: "/work/app",
  model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
  workspace: { current_dir: "/work/app", project_dir: "/work/app", added_dirs: [] },
  version: "2.1.346",
  output_style: { name: "default" },
  cost: { total_cost_usd: 1.2801, total_duration_ms: 45000, total_lines_added: 1 },
  context_window: {
    total_input_tokens: 252345,
    context_window_size: 400000,
    used_percentage: 64,
    remaining_percentage: 36,
    current_usage: { input_tokens: 345, output_tokens: 9000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 250000 },
  },
  exceeds_200k_tokens: false,
  effort: { level: "high" },
  rate_limits: { five_hour: { used_percentage: 31.4, resets_at: 1797400000 }, seven_day: { used_percentage: 12, resets_at: 1797900000 } },
  ...over,
});

let home: string;
let relayRoot: string;
let sessions: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "nd-runtime-statusline-"));
  relayRoot = join(home, "nd-relay");
  sessions = join(relayRoot, "dev-1", "sessions");
  await mkdir(sessions, { recursive: true });
  await mkdir(join(home, ".config", "nd-relay"), { recursive: true });
  await writeFile(join(home, ".config", "nd-relay", "container-id"), "dev-1\n");
  await writeFile(join(sessions, `${SESSION}.json`), "{}");
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

type Git = { head?: string; remote?: string };
async function run(stdin: string, over: { env?: NodeJS.ProcessEnv; git?: Git; display?: readonly string[] } = {}): Promise<FakeIo & { code: number }> {
  const fake = fakeIo({ home, env: over.env ?? {}, stdin });
  const git = over.git ?? { head: `${COMMIT}\nmain\n`, remote: "https://github.com/acme/web.git\n" };
  fake.io.exec = async (_command, args): Promise<ExecResult> => {
    const output = args.includes("remote") ? git.remote : git.head;
    return output === undefined ? { code: 128, output: "fatal: /work/app" } : { code: 0, output };
  };
  return { ...fake, code: await main(["statusline", ...(over.display ?? [])], fake.io.env, { io: fake.io, uid: 0, relayRoot }) };
}
const written = async (): Promise<unknown> => JSON.parse(await readFile(join(sessions, `${SESSION}.status.json`), "utf8"));

describe("statusline", () => {
  it("入力の見本から契約の形のファイルを書き、同じ中身の 1 行を出す。知らない項目・会話ログの場所・フルパスは書かない", async () => {
    const result = await run(JSON.stringify(sample({ unknown: "ひみつ" })), { env: { CLAUDE_CONFIG_DIR: "/work/.nd/home/.claude/ndf/accounts/acme-dev" } });
    expect([result.code, result.out, result.err]).toEqual([0, ["Opus 5.5 · effort high · コンテキスト 252k · 5 時間 31% · 7 日 12%"], []]);
    const status = await written();
    expect(status).toEqual({
      schema: 1,
      updated_at: expect.any(String),
      model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
      effort: "high",
      context: { used_tokens: 252345, used_percentage: 64, window_size: 400000 },
      rate_limits: { five_hour_used_percentage: 31.4, seven_day_used_percentage: 12 },
      claude_code_version: "2.1.346",
      workspace: { repository: "acme/web", branch: "main", commit: COMMIT },
      account_label: "acme-dev",
    });
    expect(parseLocalSessionStatus(status)).toEqual(status);
  });

  it.each([
    ["Redmine", { primary: "redmine", redmine: { url: "https://redmine.example.com/r/" } }, { kind: "redmine", url: "https://redmine.example.com/r" }],
    ["URL の無い Redmine", { primary: "redmine" }, { kind: "redmine", url: null }],
    ["形の外れた URL の Redmine", { primary: "redmine", redmine: { url: "javascript:alert(1)" } }, { kind: "redmine", url: null }],
    ["GitHub", { primary: "github" }, undefined],
    ["設定なし", null, undefined],
  ])("リポジトリの根の設定から、チケットの管理先を書く（%s）。GitHub なら項目を付けない（#2359）", async (_name, issues, tracker) => {
    const root = join(home, "app");
    await mkdir(join(root, ".ndf"), { recursive: true });
    if (issues !== null) await writeFile(join(root, ".ndf", "project.json"), JSON.stringify({ issues }));
    await run(JSON.stringify(sample()), { git: { head: `${COMMIT}\nmain\n${root}\n`, remote: "https://github.com/acme/web.git\n" } });
    const status = await written();
    expect((status as { workspace: object }).workspace).toEqual({ repository: "acme/web", branch: "main", commit: COMMIT, ...(tracker === undefined ? {} : { tracker }) });
    expect(parseLocalSessionStatus(status)).toEqual(status);
  });

  it.each<[string, NodeJS.ProcessEnv]>([
    ["Bedrock", { CLAUDE_CODE_USE_BEDROCK: "1" }],
    ["Vertex AI", { CLAUDE_CODE_USE_VERTEX: "true" }],
    ["Microsoft Foundry", { CLAUDE_CODE_USE_FOUNDRY: "1" }],
    ["API キー", { ANTHROPIC_API_KEY: "acme-dummy" }],
    ["NDF の中継の従量の接続", { NDF_CLAUDE_ACCOUNT: "metered" }],
    ["NDF の中継の API キー", { NDF_CLAUDE_ACCOUNT: "key:acme" }],
  ])("従量のセッション（%s）では、費用を書き、ドルで出す（#884）", async (_name, env) => {
    expect((await run(JSON.stringify(sample({ rate_limits: undefined })), { env })).out).toEqual(["Opus 5.5 · effort high · コンテキスト 252k · $1.28"]);
    expect(await written()).toMatchObject({ usd_metered: 1.2801 });
  });

  it.each<[string, NodeJS.ProcessEnv, Record<string, unknown>]>([
    ["利用上限が渡る月額固定で、API キーの変数も残っている", { ANTHROPIC_API_KEY: "acme-dummy" }, {}],
    ["手掛かりが無い", {}, { rate_limits: undefined }],
    ["クラウドの接続を切っている", { CLAUDE_CODE_USE_BEDROCK: "0", ANTHROPIC_API_KEY: "" }, { rate_limits: undefined }],
    ["NDF のアカウントの名前が metered で始まるだけ", { NDF_CLAUDE_ACCOUNT: "metered-team" }, { rate_limits: undefined }],
  ])("月額固定か分からないセッション（%s）では、費用を書かず、ドルも出さない（#884）", async (_name, env, over) => {
    expect((await run(JSON.stringify(sample(over)), { env })).out.join()).not.toContain("$");
    // 書いた時刻は、秒が 21.28 のようなときに金額と同じ並びになるので、除いて比べる
    expect(JSON.stringify({ ...(await written() as object), updated_at: undefined })).not.toMatch(/usd|1\.28/);
  });

  it("欠けた項目と null の項目は、0 にせず、書きも出しもしない", async () => {
    const input = sample({ effort: undefined, cost: {}, rate_limits: undefined, context_window: { context_window_size: 200000, used_percentage: null, current_usage: null } });
    expect((await run(JSON.stringify(input), { git: {} })).out).toEqual(["Opus 5.5"]);
    expect(await written()).toEqual({ schema: 1, updated_at: expect.any(String), model: { id: "claude-opus-5-5", display_name: "Opus 5.5" }, context: { window_size: 200000 }, claude_code_version: "2.1.346" });
  });

  it("token の量が揃っていなければ量を書かず、使用率から逆算して出す", async () => {
    const input = sample({ context_window: { context_window_size: 400000, used_percentage: 63, current_usage: { input_tokens: 345 } } });
    expect((await run(JSON.stringify(input))).out.join()).toContain("コンテキスト 252k ");
    expect(await written()).toMatchObject({ context: { used_percentage: 63, window_size: 400000 } });
    expect(JSON.stringify(await written())).not.toContain("used_tokens");
  });

  it.each([
    ["git@github.com:acme/web.git", "acme/web"],
    ["https://user:himitsu@github.com/acme/web", "acme/web"],
    ["https://git.example.com/acme/web.git", undefined],
    ["/home/me/acme/web", undefined],
  ])("取得元 %s のリポジトリは %s", async (remote, repository) => {
    await run(JSON.stringify(sample()), { git: { head: `${COMMIT}\nHEAD\n`, remote } });
    expect((await written()) as object).toMatchObject({ workspace: repository === undefined ? { commit: COMMIT } : { repository, commit: COMMIT } });
    const text = JSON.stringify(await written());
    for (const secret of ["himitsu", "/home/me", "HEAD"]) expect(text).not.toContain(secret);
  });

  it("メールアドレスの形のアカウントの名前は書かない", async () => {
    await run(JSON.stringify(sample()), { env: { CLAUDE_CONFIG_DIR: "/x/ndf/accounts/ops@example.com" } });
    expect(JSON.stringify(await written())).not.toContain("ops");
  });

  it("送らない会話・セッションファイルの無い会話では、1 行だけを出して書かない", async () => {
    expect((await run(JSON.stringify(sample()), { env: { ND_RUNTIME_NO_RELAY: "1" } })).out).toHaveLength(1);
    for (const id of ["0190a0b0-0000-7000-8000-00000000000d", "../escape"]) expect((await run(JSON.stringify(sample({ session_id: id })))).out).toHaveLength(1);
    expect(await readdir(sessions)).toEqual([`${SESSION}.json`]);
  });

  it("壊れた入力でも 0 で終わり中身を出さない。書けないときも 1 行を出して 0 で終わる", async () => {
    const broken = await run("{ひみつ");
    expect([broken.code, broken.out]).toEqual([0, []]);
    expect(broken.err.join("\n")).not.toContain("ひみつ");
    // 書く先がディレクトリで、置き換えられない
    await mkdir(join(sessions, `${SESSION}.status.json`, "x"), { recursive: true });
    const failed = await run(JSON.stringify(sample()));
    expect([failed.code, failed.out.length, failed.err.length]).toEqual([0, 1, 1]);
  });

  describe("NDF の会話の量のしきい値（#881）", () => {
    /** 偽の `ndf`。打たれた引数・作業場所・環境変数を `calls` に残し、`body` を動かす */
    async function fakeNdf(body: string): Promise<{ PATH: string; NDF_CONTEXT_LIMIT: string }> {
      const bin = join(home, "bin");
      await mkdir(bin, { recursive: true });
      await writeFile(join(bin, "ndf"), `#!/bin/sh\necho "$* $PWD $NDF_CONTEXT_LIMIT" >> '${home}/calls'\n${body}\n`, { mode: 0o755 });
      return { PATH: `${bin}:/usr/bin:/bin`, NDF_CONTEXT_LIMIT: "260000" };
    }
    const answer = (decide: number, limit: number): string => `echo '${JSON.stringify({ tool: "relay", metrics: { decide_from: decide, limit } })}'`;
    const calls = async (): Promise<string[]> => (await readFile(join(home, "calls"), "utf8")).trim().split("\n");
    const input = (): string => JSON.stringify(sample({ workspace: { current_dir: home } }));
    const thresholds = (): string => join(sessions, `${SESSION}.thresholds`);

    it("会話の作業場所と環境変数で `ndf relay context resolve` に聞いて状態に書き、次の更新では聞き直さず、端末の 1 行にも出す", async () => {
      const env = await fakeNdf(answer(200_000, 250_000));
      await run(input(), { env });
      expect(await written()).toMatchObject({ context: { used_tokens: 252345, decide_from: 200_000, limit: 250_000 } });
      const next = await run(input(), { env });
      expect(next.out.join()).toContain("コンテキスト 252k / 250k（上限）");
      expect(await written()).toMatchObject({ context: { limit: 250_000 } });
      expect(await calls()).toEqual([`relay context resolve ${home} 260000`]);
    });

    it("上限を延ばした会話かを NDF が見分けられるよう、この会話の ID を渡す", async () => {
      const env = await fakeNdf(`echo "$CLAUDE_CODE_SESSION_ID" > '${home}/asked-for'`);
      await run(input(), { env });
      expect((await readFile(join(home, "asked-for"), "utf8")).trim()).toBe(SESSION);
    });

    it("控えが古くなると聞き直し、読めなければ前の値を残す", async () => {
      const env = await fakeNdf(answer(300_000, 400_000));
      const old = JSON.stringify({ tried_at: 0, value: { decide_from: 200_000, limit: 250_000 } });
      await writeFile(thresholds(), old);
      await run(input(), { env });
      expect(await written()).toMatchObject({ context: { decide_from: 300_000, limit: 400_000 } });
      await writeFile(thresholds(), old);
      await run(input(), { env: await fakeNdf("exit 2") });
      expect(await written()).toMatchObject({ context: { decide_from: 200_000, limit: 250_000 } });
      expect(await calls()).toHaveLength(2);
    });

    it("控えが壊れていても、ndf が無くても、しきい値の無い状態を書く", async () => {
      await writeFile(thresholds(), "{");
      const result = await run(input());
      expect([result.code, result.out.length, result.err]).toEqual([0, 1, []]);
      expect(((await written()) as { context: object }).context).toEqual({ used_tokens: 252345, used_percentage: 64, window_size: 400000 });
    });
  });

  describe("NDF の表示を包んだとき（#831）", () => {
    /** 入れた設定のコマンドの `statusline` の後を、シェルと同じく `~` を開いて返す。表示の本体は `body` */
    async function installed(body: string): Promise<string[]> {
      const settings = join(home, ".claude", "settings.json");
      const bundle = join(home, "nd-runtime.mjs");
      await mkdir(join(home, ".claude"), { recursive: true });
      await writeFile(settings, JSON.stringify({ statusLine: { type: "command", command: "bash ~/.claude/ndf-statusline.sh", refreshInterval: 5 } }));
      await writeFile(join(home, ".claude", "ndf-statusline.sh"), body);
      await writeFile(bundle, "// bundle\n");
      const { io } = fakeIo({ home });
      expect(await main(["hook-install"], {}, { io: { ...io, scriptPath: bundle }, uid: 1000, relayRoot })).toBe(0);
      const { statusLine } = JSON.parse(await readFile(settings, "utf8")) as { statusLine: { command: string } };
      return (statusLine.command.split(" statusline ")[1] ?? "").split(" ").map((word) => word.replace(/^~/, home));
    }

    it("入れた設定のコマンドが状態のファイルを書き、端末には同じ入力を受けた NDF の表示をそのまま出す", async () => {
      // 入力の最後の項目を、色の制御文字と改行を含む 2 行で返す
      const display = await installed("printf '\\033[0;36mNDF\\033[0m\\n%s' \"$(tail -c 8)\"\n");
      const result = await run(JSON.stringify(sample({ last: "もも" })), { display });
      expect([result.code, result.out, result.err]).toEqual([0, ['\u001b[0;36mNDF\u001b[0m\nもも"}'], []]);
      expect(await written()).toMatchObject({ model: { display_name: "Opus 5.5" }, context: { used_tokens: 252345 } });
    });

    it("入力の形が読めなくても NDF の表示を出し、NDF の表示が動かなければ nd ランタイムの 1 行を出す", async () => {
      expect((await run("{", { display: await installed("echo NDF\n") })).out).toEqual(["NDF"]);
      expect((await run(JSON.stringify(sample()), { display: await installed("echo 途中; exit 3\n") })).out.join()).toContain("Opus 5.5 · ");
      expect(await written()).toMatchObject({ context: { used_tokens: 252345 } });
    });
  });

  it("会話が終わると、状態のファイルも消える", async () => {
    await run(JSON.stringify(sample()));
    const fake = fakeIo({ home, stdin: JSON.stringify({ session_id: SESSION, transcript_path: "/x.jsonl", hook_event_name: "SessionEnd" }) });
    await hookCommand(fake.io, relayRoot, undefined, hookPlaces(home));
    expect(await readdir(sessions)).toEqual([]);
  });

  it("80% からの注意と 95% からの警告も、フロントと同じ言葉で出す", () => {
    expect(statusLineText({ schema: 1, context: { used_tokens: 320000, used_percentage: 80 }, rate_limits: { five_hour_used_percentage: 95.5, seven_day_used_percentage: 101 } })).toBe("コンテキスト 320k（注意） · 5 時間 95%（警告）");
  });
});
