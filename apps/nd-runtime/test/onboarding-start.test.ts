import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type RequirementsDraft, type RequirementsMeta, requirementsDraft } from "@nd-factory/contracts/onboarding";
import { contentDigest } from "@nd-factory/core/development/content-digest";
import { onboardingFiles, onboardingIssueText, repositoryBoundDigest } from "@nd-factory/core/development/onboarding-content";
import { readRequirementsFile, writeRequirementsFile } from "@nd-factory/core/requirements-file";
import { writeRequirementsBody } from "@nd-factory/core/requirements-body";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withHandedIssue } from "../src/development-issue.ts";
import { createApi, createGithub, createHome, MACHINE, OTHER_MACHINE, OTHER_TEAM, PROJECT, type Repo, repo, TEAM, THEME } from "./development-world.ts";

// 要件の案のカードの「作り始める」から、開発のセッションまでを、開発への移行と同じ記録と印で進める所（docs/nd-factory/onboarding.md の「作り始める」）。
// git は本物で、GitHub と nd-factory の API は状態を持つ偽物を使う

const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const [OTHER_PROJECT, SESSION] = [id("prj", "a003"), id("ses", "c001")];
const KEY = "01935b4e-7c2a-7d10-8f3e-0000000000aa";
const NAME = "acme-user/my-game";
const URL = `https://github.com/${NAME}/issues/1`;
const FOLDER = "2026-01-02-game-onboarding";
const HEADINGS = { what: "作るもの", usage: "遊び方", first: "最初に作る範囲", later: "後で足すもの" };
const BODY = "## 作るもの\n\n岩をよけるゲーム\nねこが主役\n\n## 遊び方\n\nぶつかるまで続ける\n\n## 最初に作る範囲\n\n- ねこが動く\n- ぶつかると終わる\n\n## 後で足すもの\n\n- 音を付ける\n";
/** 会話で「作り始めて」と言っただけのとき。カードから届いた文が無い */
const SAID = "";

let home: Awaited<ReturnType<typeof createHome>>;
let github: ReturnType<typeof createGithub>;
let api: ReturnType<typeof createApi>;
let theme: string;
const path = () => join(theme, "requirements.md");
beforeEach(async () => {
  home = await createHome();
  github = createGithub();
  api = createApi();
  theme = join(home.root, "home", "themes", "2026-01-02-game");
  await mkdir(theme, { recursive: true });
  await writeFile(join(theme, "theme.md"), `---\nid: ${THEME}\nstatus: active\n---\n\n# ねこのゲーム\n\n## 渡したもの\n`);
});
afterEach(async () => {
  await home.remove();
});

const cmd = async (args: readonly string[], input = "", onSleep?: () => void) => await home.onboard(args, input, { gh: github.gh, doFetch: api.doFetch }, onSleep);
const begin = async (input = SAID, ...more: string[]) => await cmd(["begin", path(), ...more], input);
const kept = async () => readRequirementsFile(await readFile(path(), "utf8"));
const themeText = async () => await readFile(join(theme, "theme.md"), "utf8");
const target = (): Repo => github.repos.find(({ name }) => name === NAME)!;
const makeProject = (project_id = PROJECT, main = NAME, team_id = TEAM) => void api.world.projects.push({ project_id, team_id, name: "ねこのゲーム", shared_document_repository: null, repositories: [main] });
/** `.ndf/` の用意が、もう入っている */
const settleNdf = () => void target().files!.set(".ndf/project.json", "2".repeat(40));
/** GitHub と API へ書いたものが、Issue もセッションも PC の設定も無い */
const expectNothingMade = () => expect([github.writes.filter(({ args }) => args[0] !== "repo"), api.created, api.teamUpdates]).toEqual([[], [], []]);
const madeCounts = () => [github.writes.filter(({ args }) => args[0] === "repo").length, target().issues.length, api.created.length];

/** 聞き取りを終え、要件の案を出した所まで進める。look は「おまかせ」。repository は、始めに選んだもの */
async function reviewed(repository: string): Promise<RequirementsDraft> {
  await cmd(["start", theme, "browser-game"]);
  await cmd(["repository", path(), repository]);
  if (repository !== "later") makeProject();
  const answers = Object.fromEntries(["play", "look", "control", "goal", "save", "share"].map((q) => [q, { text: `${q} の答え`, ai: q === "look" }]));
  await cmd(["answer", path()], JSON.stringify({ answers }));
  await cmd(["finish", path(), "user"], JSON.stringify({ decided: { probes: [{ viewpoint: "size", question: "ステージは 1 つにしますか", text: "1 つにする" }] } }));
  return requirementsDraft.parse((await cmd(["draft", path()], BODY)).last);
}
/** 今の案のカードを出し直す */
const reviewedAgain = async () => requirementsDraft.parse((await cmd(["draft", path()])).last);
/** 本人がカードの「作り始める」を押す。フロントと同じ印が付き、会話に届く文を返す */
function press({ headings, body, destination }: RequirementsDraft, over: Partial<RequirementsDraft["body"]> = {}, pressedAt = new Date()): string {
  const seen = { ...body, ...over };
  const files = onboardingFiles(onboardingIssueText(seen, headings));
  const project = destination?.project ?? null;
  api.world.confirmations.unshift({
    digest: destination != null && project === null ? repositoryBoundDigest(files, { id: destination.repository_id, visibility: destination.visibility }) : contentDigest(files),
    confirmation_id: `dcf_01935b4e-7c2a-7d10-8f3e-0000000${(0xd0001 + api.world.confirmations.length).toString(16)}`,
    valid: true,
    destination: destination == null || project === null ? null : { repository_id: destination.repository_id, visibility: destination.visibility, ...project },
    created_at: pressedAt.toISOString(),
  });
  return `この要件で作り始めてください。\n\n${writeRequirementsBody(seen, headings)}`;
}

describe("onboarding draft", () => {
  it("4 つの見出しの文を残し、AI が決めたことを本人が選んだ答えと分け、印を付ける渡す先を添えて出す", async () => {
    const draft = await reviewed(NAME);
    expect(draft).toEqual({
      card: "onboarding_requirements",
      headings: HEADINGS,
      body: { what: "岩をよけるゲーム\nねこが主役", usage: "ぶつかるまで続ける", first: ["ねこが動く", "ぶつかると終わる"], later: ["音を付ける"] },
      ai_decided: [expect.stringContaining("look の答え"), "ステージは 1 つにしますか: 1 つにする"],
      repository: NAME,
      destination: { repository_id: target().id, visibility: "private", project: { project_id: PROJECT, team_id: TEAM } },
    });
    // 標準入力が空なら、残した案をもう一度出す
    expect((await cmd(["draft", path()])).last).toEqual(draft);
  });

  it("リポジトリとプロジェクトは、まだ無い所だけを空にする", async () => {
    expect(await reviewed("later")).toMatchObject({ repository: null, destination: null });
    press(await reviewedAgain());
    await cmd(["repository", path(), NAME]);
    expect(await reviewedAgain()).toMatchObject({ repository: NAME, destination: { repository_id: target().id, project: null } });
  });

  it("聞き取りの途中では出さない", async () => {
    await cmd(["start", theme, "browser-game"]);
    expect((await cmd(["draft", path()], BODY)).code).toBe(1);
  });
});

describe("「作り始める」を押した要件だけで作り始める", () => {
  it("押すと、確認のカードを挟まずに、Issue を 1 件作ってセッションを 1 つ始める。もう一度実行しても増やさない", async () => {
    const draft = await reviewed(NAME);
    settleNdf();
    const { lines } = await begin(press(draft, { first: ["ねこが左右に動く"] }));
    expect(lines).toEqual([expect.objectContaining({ step: "session", state: "preparing" })]);
    expect(target().issues).toEqual([{ title: "岩をよけるゲーム", text: expect.stringMatching(/^## 作るもの\n\n岩をよけるゲーム\nねこが主役\n[\s\S]*## 受け入れ条件\n\n- \[ \] ねこが左右に動く\n\n## 後で足すもの\n\n- 音を付ける\n\n<!-- nd-development \S+ -->\n$/) }]);
    expect(api.created).toEqual([expect.objectContaining({ project_id: PROJECT, machine_id: MACHINE, repository: NAME, name: "my-game", first_message: expect.stringMatching(/Issue #1（https:.*\/issues\/1）を小さな Issue に分け、計画に入れて/) })]);
    expect((await kept()).meta.state).toBe("decided");
    expect(await themeText()).toMatch(/## 渡したもの\n\n- \d{4}-\d{2}-\d{2} .*\/issues\/1\n$/);
    expect(await home.recorded(FOLDER)).toMatchObject({ theme: THEME, from: "onboarding", repository: { name: NAME, made: true }, project_id: PROJECT, issues: [{ url: URL }], session: { machine_id: MACHINE } });
    expect((await begin()).last).toMatchObject({ step: "done", state: "preparing" });
    expect(madeCounts()).toEqual([1, 1, 1]);
  });

  it(".ndf/ の Pull Request を待ってマージしてから、Issue を作る", async () => {
    const text = press(await reviewed(NAME));
    const { last } = await cmd(["begin", path()], text, () => {
      if (target().pulls.length > 0) return;
      target().pulls.push({ number: 1, state: "open", merged: false, branch: "nd-factory/ndf-prepare-0123456789ab", from: NAME, files: [".ndf/project.json"], sha: "e".repeat(40), mergeable_state: "clean" });
      // 用意の行は、リポジトリの名前で引く
      api.world.preparation = { state: "open", number: 1, repository: NAME } as typeof api.world.preparation;
    });
    expect(last).toMatchObject({ step: "session", state: "preparing" });
    expect(target().pulls[0]?.merged).toBe(true);
  });

  it.each(["later", NAME])("会話で言っただけでは（リポジトリは %s）、外へ何も作らずにカードを出し、押した後に作る", async (repository) => {
    const draft = await reviewed(repository);
    const before = github.writes.length;
    for (const text of [SAID, BODY]) {
      const { lines } = await begin(text);
      expect(lines).toEqual([expect.objectContaining({ step: "confirm", by: "person" }), draft]);
    }
    if (repository === "later") expect(await cmd(["repository", path(), NAME])).toMatchObject({ code: 1, err: expect.stringContaining("まだ押されていない") });
    expect(github.writes).toHaveLength(before);
    expectNothingMade();
    await begin(press(draft));
    if (repository === "later") return;
    settleNdf();
    expect((await begin()).last).toMatchObject({ step: "session" });
  });

  it("届いた文を AI が書き換えるか、押した後に案を直すと、押し直すまで作らない", async () => {
    const draft = await reviewed(NAME);
    settleNdf();
    const text = press(draft);
    expect((await begin(text.replace("ねこが動く", "いぬが動く"))).last).toMatchObject({ card: "onboarding_requirements", body: { first: ["いぬが動く", "ぶつかると終わる"] } });
    await cmd(["draft", path()], BODY.replace("音を付ける", "敵を増やす"));
    expect((await begin()).last).toMatchObject({ card: "onboarding_requirements", body: { later: ["敵を増やす"] } });
    expectNothingMade();
    expect((await begin(text)).last).toMatchObject({ step: "session" });
    expect(target().issues[0]?.text).toContain("- [ ] ねこが動く\n");
  });

  it.each([
    ["公開の範囲", () => void Object.assign(target(), { visibility: "public" }), { visibility: "public" }],
    ["チーム", () => void Object.assign(api.world.projects.at(-1)!, { team_id: OTHER_TEAM }), { project: { team_id: OTHER_TEAM } }],
  ])("押した後に%sが変わると、今の渡す先のカードを出し直し、何も作らない", async (_name, change, destination) => {
    const text = press(await reviewed(NAME));
    settleNdf();
    change();
    const { lines } = await begin(text);
    expect(lines).toEqual([expect.objectContaining({ step: "confirm", by: "person" }), expect.objectContaining({ destination: expect.objectContaining({ repository_id: target().id }) })]);
    expect(lines.at(-1)).toMatchObject({ destination });
    expectNothingMade();
  });

  it("リポジトリだけがあるときに押した印は、そのリポジトリと公開の範囲を縛り、プロジェクトの確定の後は押し直さずに続く", async () => {
    await reviewed(NAME);
    const [project] = api.world.projects.splice(-1);
    const text = press(await reviewedAgain());
    expect((await begin(text)).last).toMatchObject({ step: "project", by: "person" });
    api.world.projects.push(project!);
    settleNdf();
    Object.assign(target(), { visibility: "public" });
    expect((await begin()).last).toMatchObject({ card: "onboarding_requirements" });
    expectNothingMade();
    Object.assign(target(), { visibility: "private" });
    expect((await begin()).last).toMatchObject({ step: "session", state: "preparing" });
  });

  it("最初に作る範囲が空か、theme.md が無ければ、作り始めない", async () => {
    const draft = await reviewed(NAME);
    expect((await begin(press(draft, { first: [] }))).code).toBe(1);
    await rm(join(theme, "theme.md"));
    expect(await begin(press(draft))).toMatchObject({ code: 1, err: expect.stringContaining("theme.md を書いてから") });
    expectNothingMade();
  });
});

describe("「あとで作る」で押した、渡す先が空の印", () => {
  const OLD = "acme-user/old";
  /** 押した後、リポジトリの名前を選んでもらう所 */
  async function pressedLater(pressedAt?: Date): Promise<void> {
    const text = press(await reviewed("later"), {}, pressedAt);
    expect((await begin(text)).last).toMatchObject({ step: "repository", by: "ai", state: "undecided" });
  }

  it("その後に作った private のリポジトリと、本人が確定したプロジェクトに、1 回の「作り始める」で進む。ほかには書かない", async () => {
    github = createGithub([repo({ name: OLD })]);
    makeProject(OTHER_PROJECT, OLD);
    await pressedLater();
    expect((await cmd(["repository", path(), NAME])).last).toEqual({ state: "created", repository: NAME });
    expect(github.writes[0]?.args).toEqual(["repo", "create", NAME, "--private", "--add-readme"]);
    expect((await begin()).last).toMatchObject({ step: "project", by: "person" });
    expect((await begin(SAID, "--project", OTHER_PROJECT)).last).toMatchObject({ step: "project", by: "person" });
    expectNothingMade();
    makeProject();
    settleNdf();
    expect((await begin()).last).toMatchObject({ step: "session", state: "preparing" });
    expect(api.created).toEqual([expect.objectContaining({ project_id: PROJECT, repository: NAME })]);
    expect(github.repos.find(({ name }) => name === OLD)).toMatchObject({ issues: [], pulls: [] });
    expect(JSON.stringify(github.writes)).not.toContain(OLD);
  });

  it.each([
    ["押した後に公開にした", {}, { visibility: "public" }],
    ["押す前からあった", {}, { created_at: "2025-12-31T00:00:00Z" }],
    ["この移行が作ったものでない", { made: undefined }, {}],
  ])("%sリポジトリには使えず、カードを出し直す", async (_name, recorded, changed) => {
    await pressedLater(new Date(Date.now() - 60_000));
    await cmd(["repository", path(), NAME]);
    makeProject();
    settleNdf();
    Object.assign(target(), changed);
    if ("made" in recorded) {
      const { repository, ...record } = await home.recorded(FOLDER);
      await home.put(FOLDER, { "record.json": JSON.stringify({ ...record, repository: { name: repository!.name, id: repository!.id } }) });
    }
    expect((await begin()).last).toMatchObject({ card: "onboarding_requirements", repository: NAME });
    expectNothingMade();
  });
});

describe("途中で止まった後の続き", () => {
  it("Issue の応答が無くても、続きはできていたものを使う", async () => {
    const text = press(await reviewed(NAME));
    settleNdf();
    const { onIssue } = github.state;
    let late: () => string = () => "";
    github.state.onIssue = (make) => {
      late = make;
      throw Object.assign(new Error("gh が時間内に終わりませんでした"), { code: "ETIMEDOUT" });
    };
    expect(await begin(text)).toMatchObject({ code: 1, err: expect.stringContaining("分からない") });
    late();
    github.state.onIssue = onIssue;
    expect((await begin()).last).toMatchObject({ step: "session" });
    expect(madeCounts()).toEqual([1, 1, 1]);
  });

  it("セッションを始められなくても、できた Issue を残し、続きはセッションだけを、選んだ PC で始める", async () => {
    const text = press(await reviewed(NAME));
    settleNdf();
    api.world.startReply = () => "session_containers_full";
    expect((await begin(text)).last).toMatchObject({ step: "session", state: "not_started", reason: "session_containers_full" });
    expect((await kept()).meta.state).toBe("decided");
    expect(await themeText()).toContain(URL);
    api.world.startReply = () => "ok";
    expect((await begin(SAID, "--machine", OTHER_MACHINE)).last).toMatchObject({ step: "session", state: "preparing", machine_id: OTHER_MACHINE });
    expect(madeCounts()).toEqual([1, 1, 1]);
  });

  it("セッションの応答が無ければ、続きは同じ冪等キーで確かめる", async () => {
    const text = press(await reviewed(NAME));
    settleNdf();
    api.world.startReply = () => "lost";
    expect((await begin(text)).code).toBe(1);
    api.world.startReply = () => "ok";
    expect((await begin()).last).toMatchObject({ step: "session", state: "preparing" });
    expect(madeCounts()).toEqual([1, 1, 1]);
  });
});

describe("前の requirements.md の印からの続き", () => {
  /** 前の nd ランタイムが、requirements.md に作ったものを残した所 */
  async function former(meta: Partial<RequirementsMeta>, issues: Repo["issues"] = []): Promise<void> {
    await reviewed("later");
    github = createGithub([repo({ name: NAME, issues })]);
    makeProject();
    settleNdf();
    const file = await kept();
    await writeFile(path(), writeRequirementsFile({ ...file, meta: { ...file.meta, ...meta } }, HEADINGS));
  }
  const repository = { name: NAME, created: true };
  const session = { key: KEY, project_id: PROJECT, machine_id: MACHINE } as NonNullable<RequirementsMeta["session"]>;
  const marked = { title: "前の題", text: `前の文\n\n<!-- nd-onboarding ${KEY} -->\n` };
  const expectCarried = async () => {
    const { meta } = await kept();
    expect([meta.repository, meta.issue, meta.session]).toEqual([undefined, undefined, undefined]);
  };

  it.each([
    ["リポジトリまで", { repository }],
    ["作成を頼んだリポジトリまで", { repository: { name: NAME, created: false } }],
    ["Issue の作成を頼んだ所まで", { repository, issue: { key: KEY } }],
  ])("%sなら、記録へ写して元の項目を消し、押した後に、あるものを使って続ける", async (_name, meta) => {
    await former(meta, "issue" in meta ? [marked] : []);
    if (!meta.repository.created) await cmd(["repository", path(), NAME]);
    const draft = await reviewedAgain();
    expect(draft).toMatchObject({ repository: NAME, destination: { project: { project_id: PROJECT } } });
    await expectCarried();
    expect((await begin(press(draft))).last).toMatchObject({ step: "session", state: "preparing" });
    expect(madeCounts()).toEqual([0, 1, 1]);
  });

  it("Issue までできていれば、押し直さずに、その Issue でセッションだけを始める", async () => {
    await former({ state: "decided", repository, issue: { key: KEY, url: URL } }, [marked]);
    expect((await begin()).last).toMatchObject({ step: "session", state: "preparing" });
    await expectCarried();
    expect(madeCounts()).toEqual([0, 1, 1]);
    expect(api.created[0]?.["first_message"]).toContain(URL);
  });

  it("始まったか分からないセッションは同じ冪等キーで確かめ、始まっていたものは今の状態を出す", async () => {
    await former({ state: "decided", repository, issue: { key: KEY, url: URL }, session }, [marked]);
    await begin();
    expect(api.created).toEqual([expect.objectContaining({ idempotency_key: KEY })]);
    api.world.sessions.push({ ...api.world.sessions[0]!, session_id: SESSION, short_id: null });
    expect((await begin()).last).toMatchObject({ step: "done", state: "preparing" });
    expect(api.created).toHaveLength(1);
  });

  it("記録を写した後、元の項目を消す前に止まっても、進んだ記録を書き戻さない", async () => {
    await former({ state: "decided", repository, issue: { key: KEY, url: URL } }, [marked]);
    const before = await readFile(path(), "utf8");
    await begin();
    const record = await home.recorded(FOLDER);
    await writeFile(path(), before);
    expect((await begin()).last).toMatchObject({ step: "done" });
    expect(await home.recorded(FOLDER)).toEqual(record);
    await expectCarried();
  });

  it("作ったはずのリポジトリが見えなければ、作り直さずに止まり、印を残す", async () => {
    await former({ repository });
    github.repos.splice(0);
    expect(await begin()).toMatchObject({ code: 1, err: expect.stringContaining("作り直さずに止める") });
    expect((await kept()).meta.repository).toEqual(repository);
    expect(github.writes).toEqual([]);
  });
});

describe("Issue の文と theme.md", () => {
  it("題は「作るもの」の 1 行目で、GitHub の上限の長さで切る", () => {
    expect(onboardingIssueText({ what: `${"あ".repeat(300)}\n2 行目`, usage: "", first: ["a"], later: [] }, HEADINGS).split("\n")[0]).toBe(`# ${"あ".repeat(256)}`);
  });

  it("theme.md の「渡したもの」に足す。同じ URL は 2 度書かず、節が無ければ終わりに足す", () => {
    const added = withHandedIssue("# 名前\n\n## 渡したもの\n\n- 前のもの\n\n## ほか\n", URL, "2026-01-02");
    expect(added).toBe(`# 名前\n\n## 渡したもの\n\n- 2026-01-02 最初の Issue: ${URL}\n- 前のもの\n\n## ほか\n`);
    expect(withHandedIssue(added, URL, "2026-01-03")).toBe(added);
    // 番号の頭が同じ別の Issue は、書いてあると数えない
    expect(withHandedIssue(added.replaceAll("/issues/1", "/issues/12"), URL, "2026-01-03")).toContain(`${URL}\n`);
    expect(withHandedIssue("# 名前\n", URL, "2026-01-02")).toBe(`# 名前\n\n## 渡したもの\n\n- 2026-01-02 最初の Issue: ${URL}\n`);
  });
});
