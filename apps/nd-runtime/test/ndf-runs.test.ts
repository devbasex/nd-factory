import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCommandRunner, type CommandResult, type CommandRunner } from "../src/command.ts";
import { githubRepoOf, readRunApprovals, readSupervisorApprovals, runNdfCommand } from "../src/ndf-runs.ts";

let root: string;
let repo: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-runs-")));
  repo = join(root, "acme-app");
  await mkdir(repo);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// NDF 12.2.1（`--status` を知らない版）の実物の出力
const TOO_OLD =
  '{"tool": "run", "status": "stopped", "summary": "run の引数の誤り（使い方は標準エラーに出した）", "items": [], "metrics": {}, "cause": {"kind": "invalid", "detail": "run の引数の誤り（使い方は標準エラーに出した）"}}\n';

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });
const item = (issue: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: "issue",
  name: `#${issue}`,
  result: "running",
  mode: null,
  step: "build",
  reason: null,
  pr: null,
  usd: 0,
  started_at: "2026-12-13T14:49:15+00:00",
  updated_at: "2026-12-13T14:49:26+00:00",
  ...over,
});
const output = (items: unknown[], version: unknown = 1): CommandResult => ok(JSON.stringify({ tool: "run", status: "ok", items, metrics: { status_version: version, issues: items.length } }));
const returns = (result: CommandResult): CommandRunner => async () => result;
const fails = (code: string): CommandRunner => async () => {
  throw Object.assign(new Error(code), { code });
};

describe("githubRepoOf", () => {
  it.each([
    ["https://github.com/acme/app.git", "acme/app"],
    ["git@github.com:acme/app.git", "acme/app"],
    ["ssh://git@github.com/acme/app", "acme/app"],
    ["https://example.com/acme/app", null],
    ["", null],
  ])("origin の %s を %s と読む", async (url, expected) => {
    expect(await githubRepoOf(returns(ok(`${url}\n`)), repo)).toBe(expected);
  });
});

// 現状固定: 打てなかったときに、人へ見せる理由の文
describe("runNdfCommand", () => {
  const command = { kind: "approve", issue: 1 } as const;
  const stopped = (code: number, stdout: string): CommandRunner => returns({ code, stdout, stderr: "" });

  it.each([
    ["打てた", returns(ok("")), { state: "ok", text: null }],
    ["引数の誤り", stopped(2, TOO_OLD), { state: "unusable", text: "run の引数の誤り（使い方は標準エラーに出した）" }],
    ["要約だけがある", stopped(1, JSON.stringify({ summary: "止めた" })), { state: "failed", text: "止めた" }],
    ["理由が読めない", stopped(3, "壊れた出力"), { state: "failed", text: "ndf が終了コード 3 で終わった" }],
    ["時間切れ", fails("ETIMEDOUT"), { state: "unknown", text: "ndf が時間内に戻らなかった" }],
    ["ndf が無い", fails("ENOENT"), { state: "failed", text: "ndf が見つからない" }],
    ["起動できない", fails("EACCES"), { state: "failed", text: "ndf を起動できなかった" }],
  ])("%s", async (_name, ndf, expected) => {
    expect(await runNdfCommand(ndf, repo, command)).toEqual(expected);
  });
});

// NDF 12.2.2 の、設計のレビューと差分を持つ承認の材料と、本番へのマージの承認の材料の形（中身は作り物）
const DESIGN = {
  what: "設計の方針",
  pr: "https://github.com/acme/app/pull/5",
  summary: "## 決めたこと",
  diff: "@@ -1 +1 @@\n-a\n+b",
  design_review: { rounds: 1, findings: [{ severity: "minor", aspect: "existing_code", path: "docs/a.md", line: 3, body: "節が古い" }], done: true },
};
const MERGE = { what: "本番へのマージ", pulls: ["https://github.com/acme/app/pull/5"], head: "0123456789abcdef0123456789abcdef01234567", into: "承認すると main へマージし、本番へ反映され得る", deploys_checked: ["無い"], risks: ["差分のレビュー: していない"] };

describe("承認資料", () => {
  const approvalsOf = async (over: Record<string, unknown>) => {
    const [approval] = (await readRunApprovals(returns(output([item(1, { result: "waiting", step: "approve_requirement", approval: DESIGN, ...over })])), repo)) ?? [];
    return { digest: approval?.digest, approval };
  };

  it("設計のレビューと差分を持つ承認と、本番へのマージの承認を、承認資料の項目にする", async () => {
    const design = await approvalsOf({});
    expect(design.approval).toEqual({
      issue: 1,
      step: "approve_requirement",
      what: "設計の方針",
      digest: design.digest,
      pr: null,
      material: { summary: DESIGN.summary, diff: DESIGN.diff, design_review: { skipped: null, rounds: 1, findings: DESIGN.design_review.findings }, merge: null, unknown_fields: [], truncated: [] },
    });
    const { what: _what, ...merge } = MERGE;
    expect((await approvalsOf({ step: "approve_merge", approval: MERGE })).approval?.material).toEqual({ summary: null, diff: null, design_review: null, merge: { ...merge, reask: null }, unknown_fields: [], truncated: [] });
    expect((await approvalsOf({ approval: { ...DESIGN, design_review: { skipped: "モードを選んだ理由" } } })).approval?.material.design_review).toEqual({ skipped: "モードを選んだ理由", rounds: null, findings: [] });
  });

  describe("要求の承認（#1960）", () => {
    const REQUIREMENT = {
      what: "絞り込みを作ってよいか",
      purpose: "探すのに時間がかかる",
      acceptance_criteria: ["月で絞れる"],
      unchanged: ["並び順"],
      decisions: [{ decide: "選び方", recommendation: "選択欄", reason: "1 回で済む" }],
      approved_criteria: ["年で絞れる"],
    };
    const materialOf = async (approval: object) => (await approvalsOf({ step: "approve_requirement", approval })).approval?.material;

    it("目的・受け入れ条件・変えないこと・決めること・前に承認した受け入れ条件を、資料の項目にする", async () => {
      const { what: _what, ...fields } = REQUIREMENT;
      expect(await materialOf(REQUIREMENT)).toEqual({ summary: null, diff: null, design_review: null, merge: null, ...fields, unknown_fields: [], truncated: [] });
    });

    it("本番へのマージでなくても、もう一度承認を求めた理由を送る（#3721）", async () => {
      expect((await materialOf({ ...REQUIREMENT, reask: "受け入れ条件が変わった" }))?.merge?.reask).toBe("受け入れ条件が変わった");
    });

    it("項目の無い資料では項目ごと無いまま送り、形の違う項目は名前だけを、長い並びは切ったことを送る", async () => {
      expect(Object.keys((await materialOf({ what: "作ってよいか" })) ?? {})).toEqual(["summary", "design_review", "diff", "merge", "unknown_fields", "truncated"]);
      const material = await materialOf({ ...REQUIREMENT, decisions: [{ decide: "選び方" }], acceptance_criteria: Array.from({ length: 101 }, () => "x") });
      expect(material).toMatchObject({ unknown_fields: ["decisions"], truncated: ["acceptance_criteria"] });
      expect(material).not.toHaveProperty("decisions");
      expect(material?.acceptance_criteria).toHaveLength(100);
    });
  });

  describe("設計書とモックの項目（#2697）", () => {
    const url = "https://github.com/acme/web/blob/0123456789abcdef0123456789abcdef01234567/docs/a.md";
    const about = { issue: 12, pr: 80, title: "絞り込み" };
    const chapters = [{ path: "docs/a.md", chapter: "絞り込み", change: "月で絞る", url }];
    const mocks = [{ path: "docs/mock/a.png", screen: "一覧・PC", url }];
    const approved = { pull: "https://github.com/acme/web/pull/58", commit: "0123456789abcdef0123456789abcdef01234567" };
    const changes = [{ path: "docs/a.md", removed: false, diff: "-古い", url }];
    const materialOf = async (designs: unknown, step = "approve_design") => (await approvalsOf({ step, approval: { what: "この設計でよいか", designs } })).approval?.material;

    it("章とモック・承認の後に変わった所・無し・取れなかったを、状態ごとに送る", async () => {
      const none = { state: "none", ...about, approved, detail: "変わった所は無い" };
      const unavailable = { state: "unavailable", issue: null, pr: 81, title: null, reason: "記録が無い" };
      expect((await materialOf([{ state: "known", ...about, chapters, mocks }, { state: "known", ...about, approved, changes }, none, unavailable]))?.designs).toEqual([
        { state: "known", ...about, chapters, mocks, changes: [] },
        { state: "known", ...about, approved, chapters: [], mocks: [], changes },
        none,
        unavailable,
      ]);
    });

    it("項目の無い前の版の資料には足さず、形の違う項目は名前だけを送り、長い差分は切ったことを添える", async () => {
      expect(await materialOf(undefined)).not.toHaveProperty("designs");
      const broken = await materialOf([{ state: "known", ...about }]);
      expect(broken).not.toHaveProperty("designs");
      expect(broken?.unknown_fields).toEqual(["designs"]);
      const long = await materialOf([{ state: "known", ...about, approved, changes: [{ ...changes[0], diff: "x".repeat(20_001) }] }]);
      expect(long?.truncated).toEqual(["designs"]);
    });
  });

  it("要約値に費用と CI の結果を入れない。承認の中身・工程・課題が変われば変わる（I5）", async () => {
    const { digest } = await approvalsOf({});
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect((await approvalsOf({ usd: 9.5, ci: "failure", pr: 5, updated_at: "2026-12-13T15:49:26+00:00" })).digest).toBe(digest);
    // 鍵の順だけの違いでは変わらない
    expect((await approvalsOf({ approval: Object.fromEntries(Object.entries(DESIGN).reverse()) })).digest).toBe(digest);
    for (const over of [{ approval: { ...DESIGN, diff: "x" } }, { approval: { ...DESIGN, rollback: "新しい項目" } }, { step: "approve_merge" }, { name: "#2" }]) expect((await approvalsOf(over)).digest).not.toBe(digest);
  });

  it("差分は 1 MB で切り、切ったことと、知らない項目と形の違う項目の名前を添える。要約値は切る前の値から作る", async () => {
    const long = "あ".repeat(400_000);
    const a = await approvalsOf({ approval: { ...DESIGN, diff: `${long}a`, rollback: "新しい項目", summary: 1 } });
    const b = await approvalsOf({ approval: { ...DESIGN, diff: `${long}b`, rollback: "新しい項目", summary: 1 } });
    expect(a.digest).not.toBe(b.digest);
    expect(a.approval?.material).toMatchObject({ summary: null, unknown_fields: ["summary", "rollback"], truncated: ["diff"] });
    const diff = a.approval?.material.diff ?? "";
    expect(Buffer.byteLength(diff)).toBeLessThanOrEqual(1_048_576);
    expect(diff).toMatch(/^あ+$/);
  });

  it("秘密の形の値を伏せてから送る。要約値は伏せる前の値から作る", async () => {
    const secret = `ghp_${"A1b2".repeat(9)}`;
    const read = await approvalsOf({ approval: { ...DESIGN, summary: secret } });
    expect(read.approval?.material.summary).toBe("[redacted]");
    expect(read.digest).not.toBe((await approvalsOf({ approval: { ...DESIGN, summary: "[redacted]" } })).digest);
  });

  // NDF が承認の行に付ける見出しと文の並び（approval-material.schema.json の brief。中身は作り物）
  const BRIEF = [
    { key: "asks_for", name: "頼んでいること", text: "承認" },
    { key: "target", name: "対象", text: "PR（1 つ目）の題（バージョン 0123456789ab） https://github.com/acme/app/pull/31" },
    { key: "premise", name: "前提", text: "絞り込みを入れる話" },
    { key: "problem", name: "課題", text: "承認するまで届かない" },
    { key: "to_decide", name: "決めたいこと", text: "マージするか" },
    { key: "advice", name: "推す回答と理由", text: "推す回答は無い" },
    { key: "effects", name: "選ぶとどうなるか", text: "承認する: 版上げの PR を作る" },
    { key: "facts", name: "分かったこと・資料", text: "PR: 1 件" },
  ];
  const READ_BRIEF = {
    asks_for: "approval",
    target: { title: "PR（1 つ目）の題", version: "0123456789ab", url: "https://github.com/acme/app/pull/31" },
    premise: "絞り込みを入れる話",
    problem: "承認するまで届かない",
    to_decide: "マージするか",
    happens_next: "承認する: リリースの PR を作る",
  };

  it("承認の依頼の前置きを届け、読めない項目に数えない（#3485）", async () => {
    const { material } = (await approvalsOf({ approval: { ...DESIGN, brief: BRIEF } })).approval!;
    expect(material).toMatchObject({ brief: READ_BRIEF, unknown_fields: [] });
    expect((await approvalsOf({})).approval!.material).not.toHaveProperty("brief");
  });

  it("承認の依頼の 1 文の要約を届け、要約だけが違っても、無くても、同じ要約値にする（#3980）", async () => {
    const of = async (over: object) => (await approvalsOf({ approval: { ...DESIGN, brief: BRIEF, ...over } })).approval!;
    const [first, second, none] = [await of({ headline: "絞り込みを出すか" }), await of({ headline: "絞り込みを入れるか" }), await of({})];
    expect(first.material).toMatchObject({ brief: { ...READ_BRIEF, headline: "絞り込みを出すか" }, unknown_fields: [] });
    expect((await of({ brief: undefined, headline: "絞り込みを出すか" })).material.brief).toEqual({ headline: "絞り込みを出すか" });
    expect([second.digest, none.digest]).toEqual([first.digest, first.digest]);
    expect((await of({ brief: BRIEF.slice(1) })).digest).not.toBe(first.digest);
  });

  it("key の無い前の形の前置きは、見出しで読む（#3485）", async () => {
    const brief = [
      { name: "頼んでいること", text: "選択" },
      { name: "対象", text: "読めなかった" },
      { name: "背景", text: "絞り込みの話" },
      { name: "すぐ起きること", text: "マージする" },
    ];
    expect((await approvalsOf({ approval: { ...DESIGN, brief } })).approval!.material.brief).toEqual({ asks_for: "choice", target: { title: "読めなかった" }, background: "絞り込みの話", happens_next: "マージする" });
  });

  it("前置きも伏せ字を通してから上限で切る。形が違えば名前だけを送る（#3485）", async () => {
    const secret = `ghp_${"A1b2".repeat(9)}`;
    const of = async (brief: unknown) => (await approvalsOf({ approval: { ...DESIGN, brief } })).approval!.material;
    const { brief } = await of([
      { key: "premise", name: "前提", text: `${"あ".repeat(1_990)} ${secret}` },
      { key: "problem", name: "課題", text: "い".repeat(2_001) },
    ]);
    expect(brief).toEqual({ premise: "[redacted]", problem: "い".repeat(2_000), truncated: ["problem"] });
    const broken = await of("文");
    expect(broken).toMatchObject({ unknown_fields: ["brief"] });
    expect(broken).not.toHaveProperty("brief");
  });

  it("計画が組む承認の行の前置きを届ける。リリースの確認の要約値は、前置きが足されても変わらない（#3485）", async () => {
    const read = async (item: object) => (await readSupervisorApprovals(returns(output([item])), repo))?.[0];
    const issue = { kind: "issue", name: "#7", repo, result: "asking", reason: "本番へのマージを承認するか", approval: MERGE };
    expect((await read({ ...issue, approval: { ...MERGE, brief: BRIEF } }))?.material.brief).toEqual(READ_BRIEF);
    const release = { kind: "release", name: "minor", repo, result: "asking", reason: "2.4.0 を出しますか", pulls: [] };
    const briefed = await read({ ...release, brief: BRIEF, headline: "2.4.0 を公開するか" });
    expect(briefed?.material.brief).toEqual({ ...READ_BRIEF, headline: "2.4.0 を公開するか" });
    expect(briefed?.digest).toBe((await read(release))?.digest);
  });

  // devbasex/ai-plugins#5996 の項目の形（中身は作り物）
  const TOLD = {
    behavior_change: { state: "known", before: "選べない", after: "月で絞れる" },
    impact: { state: "known", changed: ["一覧"], api: { result: "changed", detail: "条件が増える" }, data: { result: "unchanged", detail: "" }, config: { result: "unchecked", detail: "見ていない" } },
    verification: {
      criteria: { state: "known", items: [{ criterion: "絞れる", met: true, test: "a.test.ts" }] },
      ci: { state: "known", result: "passed", head: "0123456", passed: 3, failed: [], running: [] },
      review: { state: "none", detail: "差分のレビューをしない設定" },
    },
    unverified: { state: "unavailable", reason: "回答を読めない", items: [{ what: "本番の量", impact: "遅くなる" }] },
    rollback: { state: "known", steps: "PR を取り消す", minutes: 5, data_change: false },
    change_size: { state: "known", files: 2, additions: 30, deletions: 4 },
  };

  it("値がある・無し・取れなかったを、そのまま見分けて送る。項目の無い古い NDF では、項目ごと無いまま送る", async () => {
    const { material } = (await approvalsOf({ approval: { ...DESIGN, ...TOLD } })).approval!;
    const { verification, ...rest } = TOLD;
    expect(material).toMatchObject({ ...rest, ...verification, unknown_fields: [], truncated: [] });
    const old = (await approvalsOf({})).approval!.material;
    for (const name of [...Object.keys(rest), ...Object.keys(verification)]) expect(old).not.toHaveProperty(name);
  });

  it("形の違う項目は名前だけを送り、長い並びは切ったことを残す。確認結果の CI が変わっても要約値は変わらない", async () => {
    const changed = Array.from({ length: 101 }, () => "x");
    const read = await approvalsOf({ approval: { ...DESIGN, ...TOLD, rollback: { state: "known" }, impact: { ...TOLD.impact, changed }, verification: { ...TOLD.verification, cost: 1 } } });
    expect(read.approval?.material).toMatchObject({ unknown_fields: ["rollback", "verification.cost"], truncated: ["impact"] });
    expect(read.approval?.material).not.toHaveProperty("rollback");
    const digestWith = async (verification: object) => (await approvalsOf({ approval: { ...DESIGN, ...TOLD, verification } })).digest;
    const digest = await digestWith(TOLD.verification);
    expect(await digestWith({ ...TOLD.verification, ci: { state: "known", result: "failed", head: "0123456", passed: 2, failed: ["lint"], running: [] } })).toBe(digest);
    expect(await digestWith({ ...TOLD.verification, review: { state: "none", detail: "別の理由" } })).not.toBe(digest);
  });

  it("リリースの確認は、このリポジトリの項目だけを読む。材料の無い前の版でも、含む PR を出す", async () => {
    const asking = { kind: "release", name: "minor", repo, result: "asking", reason: "2.4.0 を出しますか", since: "v2.3.0", lines: 10, pulls: [{ number: 7, title: "直した" }] };
    const level_reason = { state: "known", text: "機能の追加" };
    const read = async (...items: unknown[]) => await readSupervisorApprovals(returns(output(items)), repo);
    const [release, ...others] = (await read({ kind: "issue" }, { ...asking, repo: "/work/other" }, { ...asking, level_reason })) ?? [];
    expect(others).toEqual([]);
    expect(release).toMatchObject({ issue: null, step: "release", what: "2.4.0 を出しますか", pr: null, reply: { approved: "2.4.0 で出す", rejected: "2.4.0 はまだ出さない。理由: " }, material: { level_reason, included_pulls: { state: "known", items: asking.pulls } } });
    expect(release?.material).not.toHaveProperty("rollback");
    // 測った行の数だけが変わっても、同じ確認のまま。含む PR が増えたら別の確認になる
    expect((await read({ ...asking, level_reason, lines: 99 }))?.[0]?.digest).toBe(release?.digest);
    expect((await read({ ...asking, level_reason, pulls: [] }))?.[0]?.digest).not.toBe(release?.digest);
    // 引数を知らない版は「無い」、時間切れは「読めない」
    expect(await readSupervisorApprovals(returns({ code: 2, stdout: TOO_OLD, stderr: "" }), repo)).toEqual([]);
    expect(await readSupervisorApprovals(fails("ETIMEDOUT"), repo)).toBeNull();
  });

  it.each([
    ["項目 version があれば、問いの文より先に使う", { version: "12.6.0" }, "12.6.0"],
    ["version が無ければ、問いの文の出すバージョンを読み、前のバージョンと取り違えない", {}, "12.5.0"],
    ["version が空なら、問いの文から読む", { version: "" }, "12.5.0"],
  ])("リリースの確認への回答は、問いのバージョンを挙げる: %s（#1848）", async (_, over, version) => {
    const reason = "minor でバージョン 12.5.0 を出すか（前のバージョン ndf--v12.4.49 から 120 行・PR 2 本 #7 #8）。ndf supervisor --ask でバージョンを挙げて回答する（例「12.5.0 で出す」「12.5.0 はまだ出さない」）";
    const asking = { kind: "release", name: "minor", repo, result: "asking", reason, pulls: [], ...over };
    const [release] = (await readSupervisorApprovals(returns(output([asking])), repo)) ?? [];
    expect(release?.reply).toEqual({ approved: `${version} で出す`, rejected: `${version} はまだ出さない。理由: ` });
  });

  it("リリースの確認の項目 version も問いの文のバージョンも無ければ、今の文で回答する（#1848）", async () => {
    const asking = { kind: "release", name: "minor", repo, result: "asking", reason: "前のバージョン ndf--v12.4.49 から出すか", pulls: [] };
    const [release] = (await readSupervisorApprovals(returns(output([asking])), repo)) ?? [];
    expect(release?.reply).toEqual({ approved: "MINOR で出す", rejected: "まだ出さない。理由: " });
  });

  it("形の版 2 の `ndf supervisor --status` からも、リリースの承認と Issue の承認を読む。知らない版は「無い」でなく「読めない」にする（#1608）", async () => {
    const release = { kind: "release", name: "minor", repo, result: "asking", reason: "2.4.0 を出しますか", since: "v2.3.0", lines: 10, pulls: [{ number: 7, title: "直した" }] };
    const issue = { kind: "issue", name: "#7", repo, result: "asking", reason: "本番へのマージを承認するか", title: "絞り込み", approval: MERGE };
    const rows = (read: Awaited<ReturnType<typeof readSupervisorApprovals>>) => read?.map(({ issue: number, step }) => [number, step]);
    expect(rows(await readSupervisorApprovals(returns(output([release, issue], 2)), repo))).toEqual([
      [null, "release"],
      [7, "approve_merge"],
    ]);
    expect(await readSupervisorApprovals(returns(output([release, issue], 3)), repo)).toBeNull();
    expect(await readSupervisorApprovals(returns(output([release, issue], "2")), repo)).toBeNull();
  });

  it("キューだけにある承認待ち（Issue の承認と質問・リリースの PR の承認）も読み、「版上げ」をリリースにそろえる。GitHub の上で待つものは読まない（#1016）", async () => {
    // 形は NDF 12.4.4 の `ndf supervisor --status` の項目（中身は作り物）
    const pull = { version: "2.4.0", what: "本番へのリリース", pr: "https://github.com/acme/app/pull/31", pulls: ["https://github.com/acme/app/pull/30"], head: MERGE.head, into: "main へマージする", deploys_checked: [], risks: [] };
    const releasePull = { kind: "release", name: "minor", repo, result: "asking", reason: "版上げの PR https://github.com/acme/app/pull/31 を本番へマージするか", approval: pull };
    const approval = { kind: "issue", name: "#7", repo, result: "asking", reason: "本番へのマージを承認するか", title: "絞り込み", approval: MERGE };
    const question = { kind: "issue", name: "#8", repo, result: "asking", reason: "閉じてよいか（理由: 版上げで済んだ）", title: "古い" };
    const onGithub = { ...approval, name: "#9", approval: { ...MERGE, on_github: { how: "PR のレビューを待つ" } } };
    const read = (await readSupervisorApprovals(returns(output([releasePull, approval, question, onGithub, { ...question, name: "#10", repo: "/work/other" }])), repo)) ?? [];
    expect(read.map(({ issue, step, what, pr, reply }) => ({ issue, step, what, pr, reply }))).toEqual([
      { issue: null, step: "release_pull", what: "リリースの PR #31（バージョン 2.4.0）を本番へマージするか", pr: 31, reply: { approved: "#31 を承認する", rejected: "#31 はまだ出さない。理由: " } },
      { issue: 7, step: "approve_merge", what: "本番へのマージ", pr: null, reply: { approved: "#7 を承認する", rejected: "#7 を却下する。理由: " } },
      { issue: 8, step: "supervisor_ask", what: "閉じてよいか（理由: リリースで済んだ）", pr: null, reply: { approved: "#8 を承認する", rejected: "#8 を却下する。理由: " } },
    ]);
    // 材料は、登録された承認と同じ承認資料の項目にする
    expect(read[0]?.material).toMatchObject({ merge: { pulls: pull.pulls, head: pull.head }, unknown_fields: [] });
    expect(read[2]?.material).toMatchObject({ summary: "閉じてよいか（理由: リリースで済んだ）" });
  });

  // NDF 12.4.4 の `ndf supervisor --status` の、リリースの PR の承認待ちの項目の形（中身は作り物）
  const RELEASE_PULL = {
    version: "2.4.0",
    what: "本番へのリリース",
    pr: "https://github.com/acme/app/pull/19",
    pulls: ["https://github.com/acme/app/pull/7", "https://github.com/acme/app/pull/8"],
    head: "0123456789abcdef0123456789abcdef01234567",
    into: "承認すると main へマージし、本番へ反映され得る",
    deploys_checked: ["#7: デプロイが通った https://github.com/acme/app/actions/runs/1"],
    risks: ["#8: 検証環境のデプロイの記録が無い"],
  };
  const releasePull = async (approval: unknown, reason: string | null = "リリースの PR を本番へマージするか") =>
    (await readSupervisorApprovals(returns(output([{ kind: "release", name: "minor", repo, result: "asking", reason, approval, title: null }])), repo)) ?? [];

  it("リリースの PR の承認は、approval の下の資料を読み、バージョンを出すかの承認と題と工程で見分ける", async () => {
    const { version, what: _what, pr: _pr, ...merge } = RELEASE_PULL;
    const [release] = await releasePull(RELEASE_PULL);
    expect(release).toEqual({
      issue: null,
      step: "release_pull",
      what: "リリースの PR #19（バージョン 2.4.0）を本番へマージするか",
      pr: 19,
      reply: { approved: "#19 を承認する", rejected: "#19 はまだ出さない。理由: " },
      target: "release",
      digest: release?.digest,
      material: { summary: null, design_review: null, diff: null, version, merge: { ...merge, reask: null }, unknown_fields: [], truncated: [] },
    });
    // 質問の文が無くても読む。先頭のコミットが変われば別の承認になる
    expect((await releasePull(RELEASE_PULL, null))[0]?.digest).toBe(release?.digest);
    expect((await releasePull({ ...RELEASE_PULL, head: "f".repeat(40) }))[0]?.digest).not.toBe(release?.digest);
    expect(await releasePull(null)).toEqual([]);
  });

  // NDF 12.10.0 の `ndf supervisor --status` の、版上げの PR を作らないリリースの承認待ちの形（#2306。中身は作り物）
  const RELEASE_COMMIT = {
    ...RELEASE_PULL,
    version: "2026.12.24-1225",
    pr: "",
    into: "承認すると 0123456789ab に sample--v2026.12.24-1225 のタグと GitHub Release を作り、本番へ反映され得る",
    recommend: { choice: "approve", reason: "直すコードは無い" },
    confirmations: "まとめの Issue は無い",
    commit: `https://github.com/acme/app/commit/${RELEASE_PULL.head}`,
    unreleased: "main の先頭 fedcba987654 は選んだ 0123456789ab より進んでいて、まだ出さない変更は PR 2 件（コミット 3 件）",
    links: [{ kind: "diff", url: `https://github.com/acme/app/commit/${RELEASE_PULL.head}`, label: "コミット 0123456789ab" }],
  };

  it("PR を作らないリリースの承認は、バージョンとコミットを題にした行を 1 つ作り、まだ出さない変更を資料に入れる（#2306）", async () => {
    const { version, head, into, pulls, deploys_checked, risks, confirmations, unreleased } = RELEASE_COMMIT;
    const releases = await releasePull(RELEASE_COMMIT);
    expect(releases).toEqual([
      {
        issue: null,
        step: "release",
        what: "バージョン 2026.12.24-1225（コミット 0123456）を本番へ出すか",
        pr: null,
        reply: { approved: "2026.12.24-1225 で出す", rejected: "2026.12.24-1225 はまだ出さない。理由: " },
        target: "release",
        digest: releases[0]?.digest,
        material: { summary: null, design_review: null, diff: null, version, recommendation: "承認してよい。直すコードは無い", confirmations, unreleased, merge: { pulls, head, into, deploys_checked, risks, reask: null }, unknown_fields: [], truncated: [] },
      },
    ]);
    // 出すコミットが変われば別の承認になる
    expect((await releasePull({ ...RELEASE_COMMIT, head: "f".repeat(40) }))[0]?.digest).not.toBe(releases[0]?.digest);
  });

  it.each([["commit"], ["head"], ["version"]])("PR も %s も無いリリースは、何を出すかを示せないので行を作らない（#2306）", async (name) => {
    expect(await releasePull({ ...RELEASE_COMMIT, [name]: undefined })).toEqual([]);
  });

  it("バージョンの無い PR（本番のブランチを戻す PR）は NDF の文を題にする", async () => {
    const { pr, head } = RELEASE_PULL;
    const [release] = await releasePull({ what: "main を develop へ戻す PR のマージ", pr, head });
    expect(release).toMatchObject({ step: "release_pull", what: "main を develop へ戻す PR のマージ", pr: 19, material: { merge: { head }, unknown_fields: [] } });
    expect(release?.material).not.toHaveProperty("version");
  });

  it("GitHub の上で待つ Issue の承認は、GitHub ですることを資料に入れる", async () => {
    const how = "GitHub で人が PR をマージするのを待っている（NDF はマージしない）";
    expect((await approvalsOf({ approval: { ...MERGE, on_github: { wait: "merge", how } } })).approval?.material).toMatchObject({ on_github: how, unknown_fields: [] });
  });

  it("NDF が推奨を知らせたリリースの PR の承認は、推奨を資料に入れる", async () => {
    const recommendation = "直してから承認する。#36 の検証環境のデプロイを確かめる";
    const [release] = await releasePull({ ...RELEASE_PULL, recommendation });
    expect(release?.material).toMatchObject({ recommendation, unknown_fields: [] });
  });

  // NDF 12.4.14 の `recommend` の形。`fixes` は `fix` のときだけ持つ
  it.each([
    [{ choice: "approve", reason: "直すコードも、確かめていない変更も無い" }, "承認してよい。直すコードも、確かめていない変更も無い"],
    [{ choice: "fix", reason: "含む PR に直すコードが 2 件ある", fixes: ["#7: 続きを流す", "#8: CI を直す"] }, "直してから承認する。含む PR に直すコードが 2 件ある（#7: 続きを流す / #8: CI を直す）"],
  ])("NDF が選択と理由に分けて知らせた推奨も、1 つの文にして資料に入れる: %j", async (recommend, recommendation) => {
    const [release] = await releasePull({ ...RELEASE_PULL, recommend });
    expect(release?.material).toMatchObject({ recommendation, unknown_fields: [] });
  });

  // NDF 12.4.14 から、版上げの PR の承認の材料に `confirmations`（まとめの Issue の残りの確認の文）を付ける
  it("NDF が残りの確認を知らせたリリースの PR の承認は、その文を資料に入れ、未対応の項目に出さない", async () => {
    const confirmations = "v2.4.0 の確認 https://github.com/acme/app/issues/20: 残り 2 件（AI が確かめる 2 件・人の確認 0 件）";
    const [release] = await releasePull({ ...RELEASE_PULL, confirmations });
    expect(release?.material).toMatchObject({ confirmations, unknown_fields: [] });
  });

  it("残りの確認を知らせない NDF の資料には、残りの確認を入れない", async () => {
    const [release] = await releasePull(RELEASE_PULL);
    expect(release?.material).not.toHaveProperty("confirmations");
    expect(release?.material.unknown_fields).toEqual([]);
  });

  it("知らない選択の推奨は文にせず、項目の名前だけを出す", async () => {
    const [release] = await releasePull({ ...RELEASE_PULL, recommend: { choice: "later", reason: "待つ" } });
    expect(release?.material).not.toHaveProperty("recommendation");
    expect(release?.material.unknown_fields).toEqual(["recommend"]);
  });

  it("承認を待っていない課題と、読めない形の承認には付けない", async () => {
    expect(await approvalsOf({ result: "running" })).toEqual({ digest: undefined, approval: undefined });
    expect(await approvalsOf({ approval: "x" })).toEqual({ digest: undefined, approval: undefined });
  });

  it("知らない版か、ndf を読めなければ null を返す", async () => {
    expect(await readRunApprovals(returns(output([item(1, { result: "waiting", step: "approve_requirement", approval: DESIGN })], "2.0")), repo)).toBeNull();
    expect(await readRunApprovals(fails("ETIMEDOUT"), repo)).toBeNull();
  });
});

/** 番号のプロセスが無いか、終わって回収を待つだけ（ゾンビ）か。シグナルの届く間を見込んで、少しだけ見直す */
async function gone(pid: number): Promise<boolean> {
  for (let tries = 0; tries < 20; tries += 1) {
    const state = await promisify(execFile)("ps", ["-o", "stat=", "-p", String(pid)]).then(
      (r) => r.stdout.trim(),
      () => "",
    );
    if (state === "" || state.startsWith("Z")) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

describe("createCommandRunner", () => {
  it("指定した作業ディレクトリで打つ。時間切れ・止める合図・コマンドが無いときは、種類の分かる失敗を投げる", async () => {
    const script = join(root, "cmd");
    await writeFile(script, '#!/bin/sh\n[ "$1" = wait ] && sleep 30\npwd\n');
    await chmod(script, 0o755);
    const run = createCommandRunner(script);
    expect(await run([], { cwd: repo })).toEqual({ code: 0, stdout: `${repo}\n`, stderr: "" });
    await expect(run(["wait"], { timeoutMs: 50 })).rejects.toMatchObject({ code: "ETIMEDOUT" });
    await expect(run(["wait"], { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ code: "ABORT_ERR" });
    await expect(createCommandRunner(join(root, "none"))([])).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("出力が見張る長さ進まなければ、子の起こしたプロセスまで止めて EIDLE を投げる。出力が続く間は打ち切らない", async () => {
    const script = join(root, "cmd");
    const next = join(root, "next");
    // idle は、孫の sleep の番号を出してから黙る。busy は、1 回出し、次の合図のファイルができてからもう 1 回出す
    await writeFile(script, '#!/bin/sh\nif [ "$1" = idle ]; then sleep 30 & echo $!; wait; fi\nif [ "$1" = busy ]; then echo tick; until [ -e "$2" ]; do sleep 0.01; done; echo tick; fi\n');
    await chmod(script, 0o755);
    const run = createCommandRunner(script);
    // 見張る時計だけを止め、子の出力を受けてから進める。子の起動の速さで合否を変えない
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // 進める長さの合計は見張る長さを超えるので、出力で測り直さなければ打ち切られる
      const onOutput = (): void => {
        vi.advanceTimersByTime(199);
        writeFileSync(next, "");
      };
      expect((await run(["busy", next], { idleMs: 200, onOutput })).stdout).toBe("tick\n".repeat(2));

      let onStarted: (pid: number) => void = () => {};
      const started = new Promise<number>((resolve) => (onStarted = resolve));
      const idle = expect(run(["idle"], { idleMs: 200, onOutput: (text) => onStarted(Number(text.trim())) })).rejects.toMatchObject({ code: "EIDLE" });
      const grandchild = await started;
      expect(grandchild).toBeGreaterThan(0);
      vi.advanceTimersByTime(200);
      await idle;
      vi.useRealTimers();
      expect(await gone(grandchild)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
