import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hookCommand } from "../src/hook.ts";
import { fakeIo } from "./support.ts";

// 設定の口の hook（docs/nd-factory/mission-setting-plans.md の「口の案内と、秘密を書くのを止める hook」）。
// 秘密の形に当たる作り物の値は、この検査とリポジトリの検査に止められないよう、分けて書く

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const TALK = "0190a0b0-0000-7000-8000-00000000000c";
const OTHER_TALK = "0190a0b0-0000-7000-8000-00000000000d";
const GIVEN = "acme-given-value-1";
const HELD = "acme-held-value-22";
const SHAPED = "ghp_" + "acmeExample0123456789";
const JWT = ["eyJhbGciOiJub25lIn0", "eyJzdWIiOiJhY21lIn0", "c2lnbmF0dXJl"].join(".");
const CREDENTIAL_URL = "https://user" + ":pass@example.com/";
const NO_CLOUD = "Exit code 255\nUnable to locate credentials. You can configure credentials by running \"aws configure\".";

let root: string;
let work: string;
let repo: string;
let secrets: string;
let features: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-settings-hooks-")));
  work = join(root, "work");
  repo = join(work, "app");
  secrets = join(root, "secrets");
  features = join(root, "features.json");
  for (const dir of [join(work, ".nd"), repo, join(secrets, "held"), join(root, "relay", SES), join(root, ".config", "nd-relay")]) await mkdir(dir, { recursive: true });
  await writeFile(join(root, ".config", "nd-relay", "container-id"), SES);
  await writeFile(features, '{"session_settings":true}');
  await writeFile(join(secrets, "secrets.json"), JSON.stringify([{ name: "ACME_KEY", kind: "env", value: GIVEN }, { name: "ACME_SHORT", kind: "env", value: "short" }]));
  await writeFile(join(secrets, "held", "hld_1"), HELD);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

type Call = { event?: string; tool?: string; input?: Record<string, unknown>; error?: string; talk?: string; worker?: boolean };
/** hook を 1 回打ち、Claude Code へ返す答えを読む。何も返さなければ null。どんなときも終了コードは 0 */
async function hook({ event = "PreToolUse", tool = "Write", input = {}, error, talk = TALK, worker = false }: Call): Promise<Record<string, string> | null> {
  const given = { session_id: talk, hook_event_name: event, tool_name: tool, tool_input: input, cwd: repo, ...(error === undefined ? {} : { error }) };
  // 中継が起動した会話だけが、中継の環境変数に自分の ID を持つ
  const env = { PATH: process.env["PATH"], ND_SECRETS: secrets, ...(worker ? {} : { NDF_RELAY_SESSION: talk, NDF_RELAY_DIR: "/state/relay/session" }) };
  const { io, out } = fakeIo({ home: root, env, stdin: JSON.stringify(given) });
  io.scriptPath = join(root, "nd-runtime.mjs");
  expect(await hookCommand(io, join(root, "relay"), undefined, { featuresFile: features, workDir: work })).toBe(0);
  return out.length === 0 ? null : (JSON.parse(out.join("")) as { hookSpecificOutput: Record<string, string> }).hookSpecificOutput;
}
const fail = (error: string, over: Call = {}) => hook({ event: "PostToolUseFailure", tool: "Bash", error, ...over });
const write = (content: string, over: Call = {}) => hook({ input: { file_path: join(repo, "a.ts"), content }, ...over });
const shell = (command: string, over: Call = {}) => hook({ tool: "Bash", input: { command }, ...over });

const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=acme", "-c", "user.email=ops@example.com", ...args], { stdio: "pipe" });
const put = async (path: string, text: string): Promise<void> => {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), text);
};

describe("口の案内", () => {
  it.each([
    ["クラウドのログイン切れ", "Error loading SSO Token: Token for acme does not exist"],
    ["認証情報の不足", NO_CLOUD],
    ["環境変数の不足", "Exit code 1\nbash: ACME_API_KEY: unbound variable"],
  ])("%s なら、nd-settings show と plan を示す", async (_name, error) => {
    const answer = await fail(error);
    expect(answer?.["hookEventName"]).toBe("PostToolUseFailure");
    expect(answer?.["additionalContext"]).toContain("nd-settings show");
    expect(answer?.["additionalContext"]).toContain("nd-settings plan --file");
  });

  it.each([
    ["GitHub", "To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable"],
    ["Claude", "Not logged in · Please run /login"],
  ])("%s のログインなら、「NDF の認証」の場所を示し、plan は示さない", async (_name, error) => {
    const text = (await fail(error))?.["additionalContext"];
    expect(text).toContain("設定 > アカウント > NDF の認証");
    expect(text).not.toContain("nd-settings plan");
  });

  it("同じ種類の 2 回目は、同じ会話に出さない。ほかの種類と、ほかの会話には出す", async () => {
    expect(await fail(NO_CLOUD)).not.toBeNull();
    expect(await fail("NoCredentialsError")).toBeNull();
    expect(await fail("ACME_API_KEY: unbound variable")).not.toBeNull();
    expect(await fail(NO_CLOUD, { talk: OTHER_TALK })).not.toBeNull();
  });

  it("一覧の形に当たらない失敗には、何も出さない", async () => {
    expect(await fail("Exit code 1\n1 test failed\nbash: i: unbound variable")).toBeNull();
  });

  it("ワーカーの会話では、案の代わりに ndf ask で頼むことを案内する", async () => {
    for (const error of [NO_CLOUD, "gh auth login"]) {
      const text = (await fail(error, { worker: true }))?.["additionalContext"];
      expect(text).toContain("ndf ask");
      expect(text).not.toContain("nd-settings plan");
    }
  });
});

describe("秘密の値をファイルに書くのを止める", () => {
  it.each([["渡した値", GIVEN], ["預けた値", HELD], ["秘密の形", SHAPED]])("%s を書こうとすると止め、hold と plan の打ち方を示す。文に値は無い", async (_name, value) => {
    const answer = await write(`export const key = "${value}";\n`);
    expect(answer?.["permissionDecision"]).toBe("deny");
    expect(answer?.["permissionDecisionReason"]).toContain("nd-settings hold --name");
    expect(answer?.["permissionDecisionReason"]).toContain("nd-settings plan --file");
    expect(JSON.stringify(answer)).not.toContain(value);
  });

  it.each([
    ["Edit", { file_path: "a.ts", old_string: "x", new_string: GIVEN }],
    ["MultiEdit", { file_path: "a.ts", edits: [{ old_string: "x", new_string: "y" }, { old_string: "z", new_string: GIVEN }] }],
    ["NotebookEdit", { notebook_path: "a.ipynb", new_source: GIVEN }],
  ])("%s で書く中身も見る", async (tool, input) => {
    expect((await hook({ tool, input }))?.["permissionDecision"]).toBe("deny");
  });

  it("ファイルの名前に値があっても、文に写さない", async () => {
    const answer = await hook({ input: { file_path: `/work/${GIVEN}.txt`, content: GIVEN } });
    expect(answer?.["permissionDecision"]).toBe("deny");
    expect(JSON.stringify(answer)).not.toContain(GIVEN);
  });

  it("作り物の JWT・認証情報つきの URL・8 文字より短い値では止めない", async () => {
    expect(await write(`${JWT}\n${CREDENTIAL_URL}\nshort\n`)).toBeNull();
  });

  it("渡した値なら、JWT の形でも止める", async () => {
    await writeFile(join(secrets, "secrets.json"), JSON.stringify([{ name: "ACME_JWT", kind: "file", value: `${JWT}\n` }]));
    expect((await write(JWT))?.["permissionDecision"]).toBe("deny");
  });

  it("ワーカーの会話では、使えない hold と plan の代わりに ndf ask を案内する", async () => {
    const answer = await write(GIVEN, { worker: true });
    expect(answer?.["permissionDecision"]).toBe("deny");
    expect(answer?.["permissionDecisionReason"]).toContain("ndf ask");
    expect(answer?.["permissionDecisionReason"]).not.toContain("nd-settings");
    expect(JSON.stringify(answer)).not.toContain(GIVEN);
  });
});

describe("秘密の値をコミットするのを止める", () => {
  beforeEach(async () => {
    git("init", "-q", "-b", "main");
    await put("kept.txt", "one\n");
    git("add", "-A");
    git("commit", "-qm", "first");
  });
  const denied = async (command: string): Promise<boolean> => {
    const answer = await shell(command);
    expect(JSON.stringify(answer)).not.toContain(GIVEN);
    return answer?.["permissionDecision"] === "deny";
  };

  it("ステージした中身に値があれば止める。コミットを打たない git は止めない", async () => {
    await put("a.env", `KEY=${GIVEN}\n`);
    git("add", "a.env");
    expect(await denied("git commit -m add")).toBe(true);
    expect(await denied("git status && echo commit")).toBe(false);
  });

  it.each([
    ["同じコマンドの git add -A", 'cd . && git add -A && git commit -m "$(cat <<\'EOF\'\ndon\'t; stop\nEOF\n)"'],
    ["パスを挙げた git add", "git add new/a.env; git commit -m add"],
    ["前に語の付くコマンド", "git add . && timeout 30 git commit -m add"],
  ])("未追跡のファイルを、%s でコミットするときも止める", async (_name, command) => {
    await put("new/a.env", `KEY=${GIVEN}\n`);
    expect(await denied(command)).toBe(true);
  });

  it.each(["git commit -am edit", "git commit -m edit kept.txt", "git -C . add -u && git commit -m edit"])("追跡しているファイルの変更を %s でコミットするときも止める", async (command) => {
    await put("kept.txt", `one\n${GIVEN}\n`);
    expect(await denied(command)).toBe(true);
  });

  it("コミットの文に値があれば止める", async () => {
    expect(await denied(`git commit --allow-empty -m "${GIVEN}"`)).toBe(true);
  });

  it("コミットに入らないファイルと、消す行の値では止めない", async () => {
    await put("old.txt", `${GIVEN}\n`);
    git("add", "-A");
    git("commit", "-qm", "before");
    await put("old.txt", "clean\n");
    await put("left.env", `KEY=${GIVEN}\n`);
    expect(await denied("git add old.txt && git commit -m clean")).toBe(false);
  });

  it("取り込む側に既にある値では、マージのコミットを止めない", async () => {
    git("switch", "-qc", "side");
    await put("fixture.txt", `${SHAPED}\n`);
    git("add", "-A");
    git("commit", "-qm", "side");
    git("switch", "-q", "main");
    git("merge", "-q", "--no-ff", "--no-commit", "side");
    expect(await denied("git commit -m merge")).toBe(false);
    await put("more.txt", `${SHAPED}\n`);
    expect(await denied("git add -A && git commit -m merge")).toBe(true);
  });
});

describe("動かない所", () => {
  const both = async (): Promise<unknown[]> => [await fail(NO_CLOUD), await write(GIVEN)];

  it("ミッションのセッションでは、どちらも動かない", async () => {
    await writeFile(join(work, ".nd", "mission"), "mission\n");
    expect(await both()).toEqual([null, null]);
  });

  it("テーマの相談では、どちらも動かない", async () => {
    await writeFile(join(work, ".nd", "consultation"), "");
    expect(await both()).toEqual([null, null]);
  });

  it("トグルが Off の間は、開発のセッションでもどちらも動かない", async () => {
    await rm(features);
    expect(await both()).toEqual([null, null]);
  });

  it("トグルのファイルが読めないときも、何も止めずに通す", async () => {
    await writeFile(features, "{");
    expect(await both()).toEqual([null, null]);
  });

  it("hook の中で失敗したら、案内も出さず、書き込みもコミットも通す", async () => {
    await writeFile(join(secrets, "secrets.json"), "{");
    await writeFile(join(root, "relay", SES, "settings-guides"), "フォルダを作れない");
    expect(await both()).toEqual([null, null]);
    expect(await shell(`git commit -m "${SHAPED}"`)).toBeNull();
  });
});
