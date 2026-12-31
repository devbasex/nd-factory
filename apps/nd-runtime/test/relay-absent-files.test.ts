import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relayMissing } from "@nd-factory/contracts/relay-rules";
import { type ApprovalMaterial, relayMaterial, type RelayMaterial } from "@nd-factory/contracts/rows/decisions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { withAbsentDocuments } from "../src/relay-absent-files.ts";
import { documentResolver, documentsOf } from "../src/relay-documents.ts";

// 既定のブランチに無い、元の依頼のファイル（#3905）。クローンは一時の場所に本物の git で作り、gh だけを代わりにする。
// 抜けとして断られるかは、API が使う relayMissing で見る

let root: string;
const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
const commit = async (path: string): Promise<void> => {
  const dir = join(root, "origin");
  await mkdir(join(dir, "docs"), { recursive: true });
  await writeFile(join(dir, path), "# 設計\n");
  git(dir, "add", ".");
  git(dir, "-c", "user.name=acme", "-c", "user.email=ops@example.com", "commit", "--quiet", "-m", path);
};

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-relay-absent-files-")));
  await mkdir(join(root, "origin"));
  git(join(root, "origin"), "init", "--quiet", "--initial-branch=main");
  await commit("docs/design.md");
  git(root, "clone", "--quiet", join(root, "origin"), "web");
  // クローンの後に、既定のブランチに入ったファイル
  await commit("docs/merged.md");
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

type PullFile = { filename: string; status: string };
type Pulls = Readonly<Record<number, readonly PullFile[]>>;
/** gh の代わり。pulls は開いている PR のファイル、closed は閉じた PR のファイル。listed は一覧に載るファイルの数の上限 */
const ghOf =
  (pulls: Pulls, { closed = {}, listed = 100 }: { closed?: Pulls; listed?: number } = {}): CommandRunner =>
  async (args) => {
    const answer = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
    if (args[0] === "pr") return answer(Object.entries(pulls).map(([number, files]) => ({ number: Number(number), changedFiles: files.length, files: files.slice(0, listed).map(({ filename }) => ({ path: filename })) })));
    const files = { ...pulls, ...closed }[Number(/\/pulls\/(\d+)\/files/.exec(args.join(" "))?.[1])];
    return files === undefined ? { code: 1, stdout: "", stderr: "HTTP 404" } : answer([files]);
  };
const added = (filename: string): PullFile => ({ filename, status: "added" });

const originalOf = (ref: string, kind = "file") => ({ ask: { evidence: [{ kind, ref, command: null, note: null, url: null, excerpt: "元の抜粋", clipped: false, redacted: false }] } }) as unknown as Pick<ApprovalMaterial, "ask" | "brief">;
const relayOf = (pulls: readonly number[], language: RelayMaterial["language"] = "ja"): RelayMaterial => ({
  language,
  title: "設計を決める",
  premise: "前提",
  problem: "課題",
  to_decide: "決めたいこと",
  options: [
    { label: "案 A", description: "速い" },
    { label: "案 B", description: "安い" },
  ],
  recommendation: { option: "案 A", reason: "速いため" },
  free_text: true,
  evidence: pulls.map((number) => ({ kind: "issue", ref: `acme/web#${String(number)}`, title: "PR", command: null, note: "設計", url: `https://github.com/acme/web/issues/${String(number)}`, excerpt: "", clipped: false, redacted: false })),
});

const check = async (relay: RelayMaterial, original: ReturnType<typeof originalOf>, gh: CommandRunner, clone = "web", repositories = [{ github_repo: "acme/web", primary: true }]) => {
  const resolver = documentResolver(repositories, async () => ({ problem: "使わない" }), { cloneOf: () => join(root, clone), gh });
  const { relay: sent, notes } = await withAbsentDocuments(relay, original, "acme/web", resolver);
  expect(relayMaterial.safeParse(sent).success).toBe(true);
  return { missing: relayMissing(sent, original, "acme/web"), added: sent.evidence.slice(relay.evidence.length), notes };
};

describe("既定のブランチに無い、元の依頼のファイル（#3905）", () => {
  it.each<[string, CommandRunner]>([
    ["開いている", ghOf({ 12: [added("docs/new.md")] })],
    ["閉じた", ghOf({}, { closed: { 12: [added("docs/new.md")] } })],
  ])("書き直しがそのファイルを持つ PR を指していれば、抜けにせず、PR にあることを資料に書く: %s PR", async (_name, gh) => {
    const found = await check(relayOf([12]), originalOf("docs/new.md:3"), gh);
    expect(found).toMatchObject({ missing: [], notes: [], added: [{ ref: "acme/web:docs/new.md:3", url: "https://github.com/acme/web/pull/12/files", note: expect.stringContaining("acme/web#12") as string }] });
  });

  it("どの PR にも無ければ、抜けにせず、指せなかったことを利用者の言語で資料に書き、元の抜粋を残す", async () => {
    // ファイルを消した PR は、そのファイルを持たない
    const gh = ghOf({ 12: [added("docs/other.md")], 13: [{ filename: "tmp/result.txt", status: "removed" }] });
    expect(await check(relayOf([12]), originalOf("tmp/result.txt"), gh)).toMatchObject({ missing: [], notes: [], added: [{ title: "tmp/result.txt", url: null, note: expect.stringContaining("開けません") as string, excerpt: "元の抜粋" }] });
    expect((await check(relayOf([], "en"), originalOf("tmp/result.txt"), gh)).added[0]?.note).toContain("cannot be opened");
  });

  it("書き直しが指していない PR にあれば断られるままにし、指す PR を返す。一覧に載りきらないファイルも読む", async () => {
    const gh = ghOf({ 12: [added("docs/other.md")], 14: [added("docs/a.md"), added("docs/new.md")] }, { listed: 1 });
    const found = await check(relayOf([12]), originalOf("docs/new.md"), gh);
    expect(found).toMatchObject({ added: [], missing: ["資料「acme/web:docs/new.md」（evidence の file）"], notes: [expect.stringContaining("PR acme/web#14 にあります")] });
  });

  it.each(["docs/design.md", "docs/design.md#承認", "docs/merged.md"])("既定のブランチにあるファイルは、PR が変えていても、抜けとして断られるままにする: %s", async (ref) => {
    const found = await check(relayOf([12]), originalOf(ref), ghOf({ 12: [{ filename: ref.replace(/#.*/, ""), status: "modified" }] }));
    expect(found).toMatchObject({ added: [], notes: [], missing: [expect.stringContaining("（evidence の file）")] });
  });

  it.each<[string, readonly number[], CommandRunner, string]>([
    ["クローンを読めない", [], ghOf({}), "none"],
    ["開いている PR の一覧を読めない", [], async () => ({ code: 1, stdout: "", stderr: "" }), "web"],
    ["書き直しが指す PR を読めない", [99], ghOf({}), "web"],
  ])("確かめられなければ足さず、断られるままにする: %s", async (_name, pulls, gh, clone) => {
    const found = await check(relayOf(pulls), originalOf("tmp/result.txt"), gh, clone);
    expect(found).toMatchObject({ added: [], notes: [expect.stringContaining("確かめられませんでした")] });
    expect(found.missing).toHaveLength(1);
  });

  it("足すと資料の上限を超えるなら足さず、減らす数を返す", async () => {
    const numbers = Array.from({ length: 20 }, (_, i) => i + 1);
    const pulls = Object.fromEntries(numbers.map((number) => [number, [added("docs/other.md")]]));
    const found = await check(relayOf(numbers), originalOf("tmp/result.txt"), ghOf(pulls));
    expect(found).toMatchObject({ added: [], notes: [expect.stringContaining("evidence を 1 件減らして")] });
  });
});

describe("登録していないリポジトリの、元の依頼のファイル（#3912）", () => {
  const REF = "other/repo:docs/plan.md:3";
  /** 呼ばれた引数を残す gh の代わり。どのファイルも PR にあると答える */
  const watchedGh = () => {
    const calls: string[] = [];
    const answer = ghOf({ 12: [added("docs/plan.md")] });
    const gh: CommandRunner = async (args, options) => {
      calls.push(args.join(" "));
      return await answer(args, options);
    };
    return { gh, calls };
  };

  it("抜けにせず、確かめられなかった資料として、元のリポジトリとパスを出す。中身は取りに行かず、元の抜粋も出さない", async () => {
    const { gh, calls } = watchedGh();
    // 同じ名前のクローンがあっても読まない
    const found = await check(relayOf([12]), originalOf(REF), gh);
    expect(found).toMatchObject({ missing: [], notes: [], added: [{ kind: "file", ref: REF, title: "docs/plan.md", url: null, excerpt: "", clipped: false, redacted: false }] });
    expect(found.added[0]?.note).toMatch(/確かめられなかった資料.*other\/repo:docs\/plan\.md/);
    expect(calls).toEqual([]);
  });

  it.each(["en", "zh-Hans", "zh-Hant", "ko", "es", "fr", "de"] as const)("利用者の言語で、元のリポジトリとパスを出す: %s", async (language) => {
    const { added: [document] } = await check(relayOf([], language), originalOf(REF), ghOf({}));
    expect(document?.note).toContain("other/repo:docs/plan.md");
    expect(document?.note).not.toContain("確かめ");
  });

  it("リポジトリの一覧を読めていなければ、登録していないとは扱わず、断られるままにする", async () => {
    const found = await check(relayOf([]), originalOf(REF), ghOf({}), "web", []);
    expect(found).toMatchObject({ added: [], missing: [`資料「${REF}」（evidence の file）`], notes: [expect.stringContaining("確かめられませんでした")] });
  });
});

describe("元の依頼のコミット（#3919）", () => {
  const ABSENT = "abcdef1";
  const head = (dir: string): string => git(join(root, dir), "rev-parse", "HEAD");

  it("登録していないリポジトリのコミットは、抜けにせず、確かめられなかった資料として出す。元の抜粋は出さない", async () => {
    const found = await check(relayOf([]), originalOf(`other/repo@${ABSENT}`, "commit"), ghOf({}));
    expect(found).toMatchObject({ missing: [], notes: [], added: [{ kind: "commit", ref: `other/repo@${ABSENT}`, title: ABSENT, url: null, excerpt: "" }] });
    expect(found.added[0]?.note).toMatch(/確かめられなかった資料.*other\/repo@abcdef1.*登録していない/);
  });

  it.each([ABSENT, "0".repeat(39) + "1"])("登録しているリポジトリに見つからないコミットも、確かめられなかった資料として出し、元の抜粋を残す: %s", async (sha) => {
    const found = await check(relayOf([]), originalOf(sha, "commit"), ghOf({}));
    expect(found).toMatchObject({ missing: [], notes: [], added: [{ kind: "commit", ref: `acme/web@${sha}`, url: null, excerpt: "元の抜粋" }] });
    expect(found.added[0]?.note).toMatch(/確かめられなかった資料.*見つからない/);
  });

  it.each(["en", "zh-Hans", "zh-Hant", "ko", "es", "fr", "de"] as const)("見つからないことを、利用者の言語で出す: %s", async (language) => {
    const { added: [document] } = await check(relayOf([], language), originalOf(ABSENT, "commit"), ghOf({}));
    expect(document?.note).toContain(`acme/web@${ABSENT}`);
    expect(document?.note).not.toContain("確かめ");
  });

  it("クローンにあるコミットと、最新にすると見つかるコミットの抜けは、断られるままにする", async () => {
    await commit("docs/later.md");
    for (const sha of [head("web"), head("origin").slice(0, 10)]) {
      expect(await check(relayOf([]), originalOf(sha, "commit"), ghOf({}))).toMatchObject({ added: [], notes: [], missing: [`資料「acme/web@${sha}」（evidence の commit）`] });
    }
  });

  it("クローンを読めない・最新にできない・リポジトリの一覧を読めないときは足さず、断られるままにする", async () => {
    git(root, "clone", "--quiet", join(root, "origin"), "offline");
    git(join(root, "offline"), "remote", "set-url", "origin", join(root, "gone"));
    const original = originalOf(ABSENT, "commit");
    for (const found of [await check(relayOf([]), original, ghOf({}), "none"), await check(relayOf([]), original, ghOf({}), "offline"), await check(relayOf([]), original, ghOf({}), "web", [])]) {
      expect(found).toMatchObject({ added: [], missing: [`資料「acme/web@${ABSENT}」（evidence の commit）`], notes: [expect.stringContaining("確かめられませんでした")] });
    }
  });
});

describe("指しても外しても断られる資料が無い（#3919）", () => {
  const LONG = `docs/${"設".repeat(60)}.md`;
  const gh = ghOf({ 12: [added("docs/new.md")] });
  beforeAll(async () => {
    await commit(LONG);
    await writeFile(join(root, "origin", "docs", "empty.md"), "");
    await commit("docs/beside-empty.md");
    git(join(root, "web"), "fetch", "--quiet", "origin");
  });

  // point は書き直しで指せば、omit は外せば出せる。cite_pull は、外したうえで、そのファイルを持つ PR を指せば出せる
  it.each<[string, string, string, "point" | "omit" | "cite_pull"]>([
    ["ファイル", "既定のブランチにある", "docs/design.md", "point"],
    ["ファイル", "既定のブランチにあり、中身が空", "docs/empty.md", "point"],
    ["ファイル", "既定のブランチにあり、中身が空で、行を指す", "docs/empty.md:1", "point"],
    ["ファイル", "既定のブランチにあり、リンクが上限を超える", LONG, "point"],
    ["ファイル", "開いている PR にある", "docs/new.md", "cite_pull"],
    ["ファイル", "どこにも無い", "tmp/result.txt", "omit"],
    ["ファイル", "登録していないリポジトリ", "other/repo:docs/plan.md", "omit"],
    ["コミット", "クローンにある", "HEAD", "point"],
    ["コミット", "見つからない", "abcdef1", "omit"],
    ["コミット", "登録していないリポジトリ", "other/repo@abcdef1", "omit"],
    ["Issue", "読めない", "#99", "point"],
    ["Issue", "登録していないリポジトリ", "other/repo#5", "point"],
    ["PR", "登録しているリポジトリ", "acme/web#13", "point"],
    ["PR", "登録していないリポジトリ", "other/repo#12", "point"],
  ])("%s: %s", async (type, _place, written, way) => {
    const kind = { ファイル: "file", コミット: "commit" }[type] ?? "issue";
    const ref = written === "HEAD" ? git(join(root, "web"), "rev-parse", "HEAD") : written;
    const original = originalOf(ref, kind);
    const resolver = documentResolver([{ github_repo: "acme/web", primary: true }], async () => ({ problem: "使わない" }), { cloneOf: () => join(root, "web"), gh });
    const pointed = await documentsOf([{ kind, ref, title: "題", note: "説明" }], resolver);
    const isAccepted = async (relay: RelayMaterial): Promise<boolean> => (await check(relay, original, gh)).missing.length === 0;
    expect({
      point: "documents" in pointed && (await isAccepted({ ...relayOf([]), evidence: pointed.documents })),
      omit: await isAccepted(relayOf([])),
      cite_pull: await isAccepted(relayOf([12])),
    }).toEqual({ point: way === "point", omit: way === "omit", cite_pull: way !== "point" });
  });

  it("空のファイルは抜粋を、リンクが上限を超えるファイルはリンクを持たない", async () => {
    const resolver = documentResolver([{ github_repo: "acme/web", primary: true }], async () => ({ problem: "使わない" }), { cloneOf: () => join(root, "web"), gh });
    const found = await documentsOf(["docs/empty.md", LONG].map((ref) => ({ kind: "file", ref, title: "題", note: "説明" })), resolver);
    expect(found).toMatchObject({ documents: [{ url: expect.stringContaining("docs/empty.md") as string, excerpt: "" }, { url: null, excerpt: "# 設計" }] });
  });
});
