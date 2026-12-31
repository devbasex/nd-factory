import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scriptPlaces } from "./fixtures/container-files.ts";

// Redmine の対象のチケットの抽出条件を決める走査の入口（#2494。docs/nd-factory/redmine-target.md）。
// 本物の session.sh を打ち、ndf と redmine-cli だけを偽物にする。条件の選び方は NDF が持つので、ここでは確かめない

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const FILTER = { trackers: { include: [{ id: 3 }] } };
const KEYS = { REDMINE_SERVER: "https://redmine.example.com", REDMINE_API_KEY: "sample-key" };
const REPORT = { metrics: { scan: { reason: "トラッカーで決めた", difference: { added: 2, removed: 5 } } } };

let root: string;
const settings = (): string => join(root, "work/web/.ndf/project.json");
const executable = (name: string, body: string): void => writeFileSync(join(root, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
/** 主リポジトリの設定。filter を渡さなければ、抽出条件が無い */
const track = (primary: string, filter?: object): void => writeFileSync(settings(), JSON.stringify({ issues: { primary, redmine: { project: "shop", ...(filter === undefined ? {} : { filter }) } } }));
const run = (args: readonly string[], vars: Record<string, string> = {}) => {
  const { status, stdout, stderr } = spawnSync("bash", [SCRIPT, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, HOME: join(root, "home"), ...scriptPlaces(root), ND_WORK: join(root, "work"), ND_SECRETS: join(root, "none"), ND_PROJECT: join(root, "project.json"), ND_CLAUDE_REAL: join(root, "claude-real"), ...vars },
  });
  return { status, stdout, stderr };
};
const scan = (args: readonly string[] = [], vars: Record<string, string> = KEYS) => run(["ticket-scan", ...args], vars);
/** 偽の ndf が受けた走査。1 行に、打った場所・接続先・引数 */
const scans = (): string[] => (existsSync(join(root, "scans")) ? readFileSync(join(root, "scans"), "utf8").trim().split("\n") : []);
const scanned = (args = "", server = KEYS.REDMINE_SERVER): string => `${join(root, "work/web")} ${server} tickets scan --write${args}`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nd-redmine-"));
  for (const dir of ["bin", "home", "work/.nd", "work/web/.ndf", "work/tools/.ndf"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "project.json"), JSON.stringify({ consultation: false, repositories: [{ github_repo: "acme/web", primary: true }, { github_repo: "acme/tools", primary: false }] }));
  // 走査は、NDF と同じく、決めた条件を打った場所の .ndf/project.json に書き、今との違いを報告する
  executable("ndf", `[ "$1" = tickets ] || exit 0\necho "$PWD $REDMINE_SERVER $*" >> "${root}/scans"\njq '.issues.redmine.filter = ${JSON.stringify(FILTER)}' .ndf/project.json > .ndf/new && mv .ndf/new .ndf/project.json\necho '${JSON.stringify(REPORT)}'`);
  executable("redmine", "exit 0");
  writeFileSync(join(root, "claude-real"), "#!/bin/bash\nprintf '%s\\0' \"$@\"\n", { mode: 0o755 });
  track("redmine");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("nd-ticket-scan", () => {
  it("初めの走査で決まった抽出条件が、メインリポジトリの .ndf/ に入る。条件が無いままでも、走査は 1 回だけにする", () => {
    expect(scan(["--once"])).toMatchObject({ status: 0, stdout: `${JSON.stringify(REPORT)}\n` });
    expect(JSON.parse(readFileSync(settings(), "utf8"))).toMatchObject({ issues: { primary: "redmine", redmine: { project: "shop", filter: FILTER } } });

    track("redmine");
    expect(scan(["--once"])).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(scans()).toEqual([scanned()]);
  });

  it("抽出条件があれば、初めの走査をしない。頼まれた走査は何度でも動き、今の条件との違いを返す", () => {
    track("redmine", FILTER);
    expect(scan(["--once"])).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(scans()).toEqual([]);

    expect(JSON.parse(scan().stdout)).toEqual(REPORT);
    scan(["--pick", "トラッカー 3"]);
    expect(scans()).toEqual([scanned(), scanned(" --pick トラッカー 3")]);
  });

  it.each([
    ["URL も API アクセスキーも無い", {}, ["REDMINE_SERVER", "REDMINE_API_KEY"], []],
    ["API アクセスキーが無い", { REDMINE_SERVER: KEYS.REDMINE_SERVER }, ["REDMINE_API_KEY"], ["REDMINE_SERVER"]],
    ["URL が無い", { REDMINE_API_KEY: KEYS.REDMINE_API_KEY }, ["REDMINE_SERVER"], ["REDMINE_API_KEY", KEYS.REDMINE_API_KEY]],
  ])("%s なら、走査せずに足りないものを出す。初めの走査では 1 回だけ出す", (_name, vars, lacks, has) => {
    const { status, stderr } = scan(["--once"], vars);
    expect(status).toBe(1);
    for (const name of lacks) expect(stderr).toContain(name);
    for (const name of has) expect(stderr).not.toContain(name);
    expect(scan(["--once"], vars)).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(scan([], vars).status).toBe(1);
    expect(scans()).toEqual([]);
  });

  it("redmine auth login で保存した資格情報でも走査する", () => {
    writeFileSync(join(root, "home/.redmine-cli.yaml"), "active_profile: work\n");
    expect(scan([], {}).status).toBe(0);
    expect(scans()).toEqual([scanned("", "")]);
  });

  it("登録のページの名前の REDMINE_URL だけなら、それを接続先にして走査し、REDMINE_SERVER の登録を勧める", () => {
    const { status, stderr } = scan([], { REDMINE_URL: "https://tickets.example.com", REDMINE_API_KEY: KEYS.REDMINE_API_KEY });
    expect(status).toBe(0);
    expect(stderr).toContain("REDMINE_SERVER");
    expect(scans()).toEqual([scanned("", "https://tickets.example.com")]);
  });

  it.each([
    ["GitHub", () => track("github")],
    ["GitHub（設定のファイルが無い）", () => rmSync(settings())],
  ])("管理先が %s なら、サブリポジトリが Redmine でも、何も出さず走査もしない", (_name, prepare) => {
    prepare();
    writeFileSync(join(root, "work/tools/.ndf/project.json"), JSON.stringify({ issues: { primary: "redmine" } }));
    for (const args of [["--once"], []]) expect(scan(args, {})).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(scans()).toEqual([]);
  });
});

describe("会話への案内", () => {
  /** 入口から `claude` を起こしたときに渡る案内。more は、前の版が渡した案内の続き */
  const guide = (more = ""): string => {
    const head = /^guide='(.*)$/m.exec(readFileSync(SCRIPT, "utf8"))?.[1] ?? "";
    return run(["claude", "claude", "--append-system-prompt", `${head}${more}`]).stdout.split("\0")[1] ?? "";
  };

  it("抽出条件が無ければ、初めの走査と、頼まれたときの走査し直しを案内する。走査した後と、条件がある間は、走査し直しだけにする", () => {
    expect(guide()).toMatch(/nd-ticket-scan --once/);
    scan(["--once"], {});
    const after = guide();
    track("redmine", FILTER);
    rmSync(join(root, "work/.nd/ticket-scanned"));
    for (const text of [after, guide()]) {
      expect(text).not.toContain("--once");
      expect(text).toMatch(/「Redmine の対象を決め直して」.*nd-ticket-scan を打って走査し直す/);
      expect(text).toMatch(/difference の、増えるチケットと減るチケット/);
    }
  });

  it("管理先が GitHub なら、何も案内しない", () => {
    track("github");
    const text = guide();
    expect(text).toContain("担当者");
    expect(text).not.toContain("nd-ticket-scan");
  });

  it("Issue と PR の番号の書き方は、前の版の案内で始めた会話でも、どの会話にも渡す（#1969）", () => {
    const butler = /^butler_guide='(.*)$/m.exec(readFileSync(SCRIPT, "utf8"))?.[1] ?? "";
    for (const text of [guide("\n- 前の版の案内"), guide(`\n${butler}`)]) {
      expect(text).not.toContain("- 前の版の案内");
      expect(text).toMatch(/番号を書くときは、毎回、GitHub へのリンクにする.*ほかのリポジトリのものは.*owner\/name#番号 の形で書く/);
      expect(text).toMatch(/管理先が Redmine のリポジトリでは、チケットの番号を GitHub へのリンクにせず、#R番号 の形で書く/);
    }
  });

  it("人と話さないバトラーと、ミッションのセッションには渡さない", () => {
    const butler = /^butler_guide='(.*)$/m.exec(readFileSync(SCRIPT, "utf8"))?.[1] ?? "";
    const given = guide(`\n${butler}`);
    expect(given).toContain(butler);
    expect(given).not.toContain("nd-ticket-scan");

    writeFileSync(join(root, "work/.nd/consultation"), "  \n");
    writeFileSync(join(root, "work/.nd/mission"), "mission/x thm_01890a5d-ac96-774b-bcce-0000000000c2 \n");
    expect(guide()).not.toContain("nd-ticket-scan");
  });
});
