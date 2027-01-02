import { developmentConfirmationCard } from "@nd-factory/contracts/development/confirmation";
import { DECISIONS_HEADINGS, DRAFT_STATUS, REQUIREMENTS_HEADINGS } from "@nd-factory/contracts/development/documents";
import { developmentProgressCard, type DevelopmentProgressKind, isWaitingForPerson } from "@nd-factory/contracts/development/progress";
import { contentDigest } from "@nd-factory/core/development/content-digest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NDF_WAIT_MS } from "../src/development-ndf.ts";
import { main } from "../src/main.ts";
import { createApi, createGithub, createHome, HOME, HOME_HISTORY, HOME_PROJECT, MACHINE, merge, MISSION_NUMBER, MISSION_TITLE, NAME, OTHER_MACHINE, OTHER_TEAM, PROJECT, type Pull, type Repo, repo, TEAM, THEME } from "./development-world.ts";
import { fakeIo } from "./support.ts";

// 開発への移行を、渡すものの確認からプロジェクトのセッションの開始まで進める所（docs/nd-factory/detail/development-start.md の「進め方」）。
// git は本物で、GitHub と nd-factory の API は状態を持つ偽物を使う

// 1 つのテストが本物の git を 200 回ほど順に起こすので、混んだ実行機では既定の 5 秒に収まらない
vi.setConfig({ testTimeout: 30_000 });

const written = (headings: Readonly<Record<string, { readonly ja: string }>>, over: Readonly<Record<string, string>> = {}): string =>
  `${[DRAFT_STATUS.ja, ...Object.entries(headings).map(([key, { ja }]) => `## ${ja}\n\n${over[key] ?? "無し"}`)].join("\n\n")}\n`;
const REQUIREMENTS = written(REQUIREMENTS_HEADINGS, { what: "買い物の一覧", needs: "- `ACME_TOKEN`: 注文を読む\n- `ACME_HELD`: もうある\n- `acme/parts`: 部品を読む" });
const DECISIONS = written(DECISIONS_HEADINGS, { person: "- 一覧から始める。理由は毎日使うため" });
const WITHHELD = "家族の名前";
const FILES = {
  "files/docs/requirements.md": REQUIREMENTS,
  "files/docs/decisions.md": DECISIONS,
  "issues/1.md": "# 買い物の一覧を作る\n\n## 受け入れ条件\n\n- [ ] 品物を足せる\n",
  "withheld.md": `- 個人の情報: ${WITHHELD}\n`,
};

let home: Awaited<ReturnType<typeof createHome>>;
let github: ReturnType<typeof createGithub>;
let api: ReturnType<typeof createApi>;
let folder: string;
beforeEach(async () => {
  home = await createHome();
  api = createApi();
});
afterEach(async () => {
  await home.remove();
});

const next = async (more: readonly string[] = [], onSleep?: () => void) => await home.cmd(["next", folder, ...more], { gh: github.gh, doFetch: api.doFetch }, onSleep);
const target = (): Repo => github.repos[0]!;
const makeProject = () => void api.world.projects.push({ project_id: PROJECT, team_id: TEAM, name: "買い物", shared_document_repository: null, repositories: [NAME] });

/** リポジトリを決め、プロジェクトと渡すものをそろえた所 */
async function prepared(one: Repo = repo(), files: Readonly<Record<string, string | Uint8Array>> = FILES): Promise<void> {
  github = createGithub([one]);
  folder = await home.start("--theme", THEME);
  await home.cmd(["repository", folder, NAME], { gh: github.gh, doFetch: api.doFetch });
  makeProject();
  await home.put(folder, files);
}
/** 本人がカードを見て「この内容で渡す」を押す */
function press(result: Awaited<ReturnType<typeof next>>): void {
  const { files, destination } = developmentConfirmationCard.parse(result.last);
  api.world.confirmations.unshift({
    digest: contentDigest(files.map((path) => ({ path, bytes: home.pushed.get(path)! }))),
    confirmation_id: `dcf_01935b4e-7c2a-7d10-8f3e-0000000${(0xd0001 + api.world.confirmations.length).toString(16)}`,
    valid: true,
    destination: { repository_id: destination.repository.id, visibility: destination.visibility, project_id: destination.project.project_id, team_id: destination.team.team_id },
  });
}
/** `.ndf/` の用意が Pull Request を出す */
const openNdf = (over: Partial<Pull> = {}): Pull => {
  const pull: Pull = { number: 1, state: "open", merged: false, branch: "nd-factory/ndf-prepare-0123456789ab", from: NAME, files: [".ndf/project.json"], sha: "e".repeat(40), mergeable_state: "clean", ...over };
  target().pulls.push(pull);
  api.world.preparation = { state: "open", number: pull.number };
  return pull;
};
/** 本人が確かめた所まで */
async function confirmed(...given: Parameters<typeof prepared>): Promise<void> {
  await prepared(...given);
  press(await next());
}
const textAt = (path: string): string | undefined => github.blobs.get(target().files!.get(path) ?? "")?.toString("utf8");
const commits = () => github.writes.filter(({ args }) => args.some((arg) => arg.endsWith("/git/commits")));
/** 外へ書いたものの全部。base64 の中身は文に戻す */
const sentOutside = (): string => [...github.writes.map(({ args, input }) => `${args.join(" ")} ${input}`), ...[...github.blobs.values()].map(String), JSON.stringify(api.created)].join("\n");
const firstMessage = (): string => String(api.created[0]?.["first_message"]);

describe("通しで進む", () => {
  it("シナリオの無い記録から、人の操作はプロジェクトの確定と渡すものの確認だけで、セッションの開始まで進む", async () => {
    github = createGithub();
    folder = await home.start("--theme", THEME);
    await home.cmd(["repository", folder, NAME], { gh: github.gh, doFetch: api.doFetch });
    expect((await next()).last).toMatchObject({ step: "project", by: "person", repository: NAME });
    makeProject();
    await home.put(folder, FILES);
    const asked = await next();
    expect(asked.last).toMatchObject({
      card: "development_confirmation",
      source: { project_id: HOME_PROJECT, repository: HOME, folder: `developments/${folder}` },
      destination: { repository: { id: 1, name: NAME }, visibility: "private", project: { project_id: PROJECT }, team: { team_id: TEAM, name: "acme" } },
      files: expect.arrayContaining(["files/docs/requirements.md", "issues/1.md"]),
    });
    press(asked);
    const done = await next([], () => target().pulls.length === 0 && openNdf());
    expect(done.last).toMatchObject({ step: "session", state: "preparing" });
    expect(target().files!.has(".ndf/project.json")).toBe(true);
    expect(textAt("docs/requirements.md")).toBe(REQUIREMENTS);
    expect(textAt("docs/decisions.md")).toBe(DECISIONS);
    expect(target().issues).toHaveLength(1);
    expect(api.created).toEqual([expect.objectContaining({ project_id: PROJECT, machine_id: MACHINE, repository: NAME, name: "sample" })]);
    // 始まった後は、今の状態を出すだけ
    expect((await next()).last).toMatchObject({ step: "done", state: "preparing" });
    expect([target().issues.length, api.created.length]).toEqual([1, 1]);
  });

  it("要求が承認前の案でも、README だけのリポジトリがもうあっても、作り直さずに使う", async () => {
    await confirmed();
    openNdf();
    expect((await next()).last).toMatchObject({ step: "session", state: "preparing" });
    expect(github.writes.filter(({ args }) => args[0] === "repo")).toEqual([]);
    expect(textAt("docs/requirements.md")).toContain(DRAFT_STATUS.ja);
  });

  it("コードのあるリポジトリでは、文書も .ndf/ も Pull Request のリンクを出して人のマージを待ち、AI はマージしない", async () => {
    await confirmed(repo({ paths: ["README.md", "src/index.ts"] }));
    const documents = (await next()).last;
    expect(documents).toMatchObject({ step: "documents", by: "person", state: "merge", url: `https://github.com/${NAME}/pull/100` });
    expect((await next()).last).toEqual(documents);
    expect(target().pulls).toHaveLength(1);
    merge(target(), target().pulls[0]!);
    const ndf = openNdf();
    expect((await next()).last).toMatchObject({ step: "ndf", by: "person", url: `https://github.com/${NAME}/pull/1` });
    expect(ndf.merged).toBe(false);
    merge(target(), ndf);
    expect((await next()).last).toMatchObject({ step: "session", state: "preparing" });
  });
});

// 現状固定テスト（#3930）: 人へ戻す段が返すものの全部。文はフロントと会話が使うので、字面まで固定する
describe("人へ戻して止まる段が返すもの", () => {
  it("リポジトリを決めていなければ、選んでもらってから決めるコマンドを示す", async () => {
    github = createGithub([repo()]);
    folder = await home.start("--theme", THEME);
    expect((await next()).last).toEqual({ step: "repository", by: "ai", state: "undecided", next: `名前を利用者に選んでもらい、development repository ${folder} <持ち主>/<名前> を実行する` });
  });

  it("空のリポジトリのまま止まっていれば、同じ名前で続けるコマンドを示す", async () => {
    await prepared();
    target().files = null;
    expect((await next()).last).toEqual({ step: "repository", by: "ai", state: "pending", repository: NAME, next: `development repository ${folder} ${NAME} を実行して、続きを済ませる` });
  });

  it("決めたリポジトリが見えなければ、作り直さずに止まる", async () => {
    await prepared();
    github.repos.pop();
    expect((await next()).last).toEqual({ step: "repository", by: "person", state: "missing", repository: NAME, reason: "GitHub で見つからない（消えたか、見る権限が無い）。作り直さずに止める" });
  });

  it("記録したプロジェクトが見えなくなっていれば、確かめてもらう", async () => {
    await prepared();
    await next();
    api.world.projects.pop();
    expect((await next()).last).toMatchObject({ step: "project", by: "person", state: "missing", repository: NAME, next: "記録したプロジェクトが見えないか、このリポジトリがメインでなくなっている。作り直さずに、利用者に確かめてもらう" });
  });

  it("文書の Pull Request が閉じられていれば、開き直しを頼む", async () => {
    await confirmed(repo({ paths: ["README.md", "src/index.ts"] }));
    expect((await next()).last).toMatchObject({ step: "documents", by: "person", state: "merge", reason: "文書は、本人にマージしてもらう" });
    target().pulls[0]!.state = "closed";
    expect((await next()).last).toMatchObject({ step: "documents", by: "person", state: "closed", url: `https://github.com/${NAME}/pull/100`, reason: "文書の Pull Request がマージされずに閉じられた。開き直してマージしてもらうか、文書を直して確かめ直してもらう" });
  });
});

describe("渡すものの確認", () => {
  it("印が無ければ、何度実行しても、外へ何も書かない", async () => {
    await prepared();
    await next();
    expect((await next()).last).toMatchObject({ card: "development_confirmation" });
    expect(github.writes).toEqual([]);
    expect(api.created).toEqual([]);
  });

  it.each<[string, () => Promise<void> | void]>([
    ["渡す中身", async () => await home.put(folder, { "files/docs/decisions.md": `${DECISIONS}\n後から足した文\n` })],
    ["始めの依頼に足す文", async () => await home.put(folder, { "message.md": "急いでください\n" })],
    ["公開の範囲", () => void (target().visibility = "public")],
    ["プロジェクトのチーム", () => void (api.world.projects[1]!.team_id = OTHER_TEAM)],
    ["サーバーの判断", () => void (api.world.confirmations[0]!.valid = false)],
  ])("印の後に%sが変わると、文書も Issue も依頼も書かず、カードを出し直す", async (_, change) => {
    await confirmed();
    await change();
    expect((await next()).last).toMatchObject({ card: "development_confirmation" });
    expect(github.writes).toEqual([]);
    expect(api.created).toEqual([]);
  });

  it(".ndf/ を待つ間に渡す先が変わっても、Issue を作る前に気づいて止まる", async () => {
    await confirmed();
    const publish = () => {
      if (target().pulls.length > 0) return;
      openNdf();
      target().visibility = "public";
    };
    expect((await next([], publish)).last).toMatchObject({ card: "development_confirmation", destination: { visibility: "public" } });
    expect(target().issues).toEqual([]);
  });

  it("文書を入れた後に中身を直して確かめ直すと、前の版を上書きせずに、新しい版を入れて指す", async () => {
    await confirmed();
    api.world.preparation = { state: "failed", number: null, problem: "push_refused", text: "" };
    await next();
    await home.put(folder, { "files/docs/decisions.md": `${DECISIONS}\n直した文\n` });
    press(await next());
    // 前の版の文書がもうあるので、README だけのリポジトリではなく、人がマージする
    expect((await next()).last).toMatchObject({ step: "documents", by: "person" });
    merge(target(), target().pulls[0]!);
    merge(target(), openNdf());
    await next();
    expect(textAt("docs/decisions.md")).toBe(DECISIONS);
    expect(textAt("docs/sample/decisions.md")).toContain("直した文");
    expect(firstMessage()).toContain("`docs/sample/requirements.md`");
  });

  it("足りない文書と、数や順の合わない Issue の文は、カードを出さずに場所を返す", async () => {
    const issue = "# 題\n\n本文\n";
    await prepared(repo(), { "files/docs/requirements.md": REQUIREMENTS, "files/src/a.md": "a", "issues/1.md": issue, "issues/2.md": issue });
    const { last } = await next();
    expect(last).toMatchObject({ step: "confirm", by: "ai", state: "blocked" });
    expect((last?.["blocked"] as { kind: string; path: string }[]).map(({ kind, path }) => [kind, path])).toEqual(
      expect.arrayContaining([["document_missing", "files/docs/decisions.md"], ["withheld_missing", "withheld.md"], ["unexpected_file", "files/src/a.md"], ["issue_order", "issues/2.md"]]),
    );
    await home.put(folder, Object.fromEntries([3, 4, 5, 6].map((n) => [`issues/${n}.md`, issue])));
    expect((await next()).last?.["blocked"]).toContainEqual({ kind: "too_many_issues", path: "issues/6.md", line: null });
  });
});

describe("外へ出さないもの", () => {
  it("渡さないもの・ミッションの番号と題・ndf-home の名前・元のリポジトリの git の履歴は、リポジトリにも Issue にも依頼にも入らない", async () => {
    await confirmed();
    openNdf();
    await next();
    expect(target().issues).toHaveLength(1);
    const sent = sentOutside();
    for (const kept of [WITHHELD, `S${MISSION_NUMBER}`, MISSION_TITLE, "家計を見直す", THEME, "ndf-home", "developments/", HOME_HISTORY]) expect(sent).not.toContain(kept);
  });

  it("ミッションの番号・ndf-home の名前・テーマのフォルダが、文書か Issue の文か依頼の文にあれば、カードを出さない", async () => {
    await prepared(repo(), { ...FILES, "files/docs/design.md": `${DRAFT_STATUS.ja}\n\nkakei/theme.md を見る\n`, "issues/1.md": `# 題\n\nS${MISSION_NUMBER} で決めた\n`, "message.md": "ndf-home を見て\n" });
    const { last } = await next();
    expect(last?.["blocked"]).toHaveLength(3);
    expect(last?.["blocked"]).toEqual(
      expect.arrayContaining([
        { kind: "home_path", path: "files/docs/design.md", line: 3 },
        { kind: "mission_session", path: "issues/1.md", line: 3 },
        { kind: "ndf_home", path: "message.md", line: 1 },
      ]),
    );
  });

  it("ミッションの題は、作るものの名前と同じことがあるので、場所を並べて本人が決める", async () => {
    await prepared(repo(), { ...FILES, "issues/1.md": `# 題\n\n${MISSION_TITLE}で決めた\n` });
    const { last } = await next();
    expect(last).toMatchObject({ card: "development_confirmation" });
    expect(last?.["findings"]).toContainEqual({ path: "issues/1.md", line: 3 });
  });

  it("登録済みのシークレットの値がふつうの語と同じでも止め、場所と次の手を示して、値は出さない", async () => {
    await home.secrets(["green"]);
    await prepared(repo(), { ...FILES, "issues/1.md": "# 題\n\n色は green にする\n" });
    const { last } = await next();
    expect(last).toMatchObject({ state: "blocked", blocked: [{ kind: "registered_secret", path: "issues/1.md", line: 3 }], next: expect.stringMatching(/書き換える.*登録から外して/) });
    expect(JSON.stringify(last)).not.toContain("green");
  });

  it("シークレットを渡したセッションで値を読めなければ、検査を済んだことにせずに止まる", async () => {
    await prepared();
    expect(await home.cmd(["next", folder], { gh: github.gh, doFetch: api.doFetch, hasSecrets: true })).toMatchObject({ code: 1, last: null, err: expect.stringContaining("検査できない") });
  });

  it("要るシークレットとリポジトリは名前と用途だけを渡し、プロジェクトに足りないものを、確認の前にも並べる", async () => {
    api.world.secrets.push({ holder: "team", name: "ACME_HELD", project_ids: [PROJECT] }, { holder: "user", name: "ACME_TOKEN", project_ids: [HOME_PROJECT] });
    await prepared();
    const missing = { secrets: [{ name: "ACME_TOKEN", purpose: "注文を読む" }], repositories: [{ name: "acme/parts", purpose: "部品を読む" }] };
    const card = await next();
    expect(card.lines[0]).toEqual({ step: "confirm", missing });
    press(card);
    openNdf();
    expect((await next()).last).toMatchObject({ step: "session", missing });
    expect(api.created[0]).not.toHaveProperty("secret_ids");
    expect(api.world.projects[1]!.repositories).toEqual([NAME]);
  });
});

describe("文書を入れる", () => {
  it("README だけのリポジトリでは、画像も含めて 1 つのコミットで入れる", async () => {
    const image = new Uint8Array([0x89, 0x50, 0xff, 0x00, 0x0a]);
    await confirmed(repo(), { ...FILES, "files/docs/mock/top.png": image });
    openNdf();
    await next();
    expect(commits()).toHaveLength(1);
    expect(new Uint8Array(github.blobs.get(target().files!.get("docs/mock/top.png")!)!)).toEqual(image);
    expect(firstMessage()).toContain("`docs/mock/`");
  });

  it("同じパスに中身の違うファイルがあれば、上書きせずに docs/<短い名前>/ の下に置き、Issue と依頼もそこを指す", async () => {
    await confirmed(repo({ paths: ["README.md", "docs/requirements.md"] }));
    await next();
    const [pull] = target().pulls;
    expect(pull?.files).toEqual(["docs/sample/decisions.md", "docs/sample/requirements.md"]);
    merge(target(), pull!);
    expect(target().files!.get("docs/requirements.md")).toBe("0".repeat(40));
    merge(target(), openNdf());
    await next();
    expect(target().issues[0]?.text).toContain("`docs/sample/requirements.md`");
    expect(firstMessage()).toContain("`docs/sample/requirements.md` と `docs/sample/decisions.md`");
  });

  it("README だけでも、ブランチの保護で拒まれたら Pull Request に替え、人がマージした後に続きから進む", async () => {
    await confirmed(repo({ isProtected: true }));
    expect((await next()).last).toMatchObject({ step: "documents", by: "person", state: "merge", url: `https://github.com/${NAME}/pull/100` });
    expect((await home.recorded(folder)).documents).toEqual({ pull: 100, folder: "docs" });
    expect(target().pulls[0]!.merged).toBe(false);
    merge(target(), target().pulls[0]!);
    openNdf();
    expect((await next()).last).toMatchObject({ step: "session" });
  });

  it("入れた後に記録を残せずに止まっても、続きは同じものを使い、2 つ目を作らない", async () => {
    await confirmed(repo({ isProtected: true }));
    await next();
    const { documents: _, ...lost } = await home.recorded(folder);
    await home.put(folder, { "record.json": JSON.stringify(lost) });
    expect((await next()).last).toMatchObject({ step: "documents", url: `https://github.com/${NAME}/pull/100` });
    expect(target().pulls).toHaveLength(1);
    merge(target(), target().pulls[0]!);
    await home.put(folder, { "record.json": JSON.stringify(lost, null, 1) });
    openNdf();
    expect((await next()).last).toMatchObject({ step: "session" });
    expect(commits()).toHaveLength(1);
  });
});

describe(".ndf/ の Pull Request", () => {
  it.each<[string, Partial<Pull>, () => void]>([
    ["nd-factory の用意の作ったものでない", {}, () => void (api.world.preparation = null)],
    ["ほかのブランチから出ている", { branch: "someone/ndf" }, () => undefined],
    ["フォークから出ている", { from: "someone/sample" }, () => undefined],
    [".ndf/ の外のファイルを変える", { files: [".ndf/project.json", "README.md"] }, () => undefined],
    ["ブランチの保護を通らない", { mergeable_state: "blocked" }, () => undefined],
    ["調べた後に先頭のコミットが変わった", {}, () => void (github.state.onMerge = () => "gh: Head branch was modified. (HTTP 409)")],
  ])("README だけでも、%sなら、マージせずにリンクを出して人に任せる", async (_, over, arrange) => {
    await confirmed();
    const pull = openNdf(over);
    arrange();
    expect((await next()).last).toMatchObject({ step: "ndf", by: "person", state: "merge", url: `https://github.com/${NAME}/pull/1` });
    expect(pull.merged).toBe(false);
    expect(target().issues).toEqual([]);
  });

  it("GitHub がマージできるかを調べている間は待ち、上限の時間を過ぎたら止まり、調べ終わればマージして進む", async () => {
    await confirmed();
    const pull = openNdf({ mergeable_state: "unknown" });
    expect(await next()).toMatchObject({ waitedMs: NDF_WAIT_MS, last: { step: "ndf", by: "ai", state: "waiting", url: `https://github.com/${NAME}/pull/1` } });
    expect(pull.merged).toBe(false);
    const settled = await next([], () => void (pull.mergeable_state = "clean"));
    expect(settled.last).toMatchObject({ step: "session" });
    expect(pull.merged).toBe(true);
  });

  it("上限の時間を過ぎても出なければ、待っていることを伝えて止まり、次の実行で続きから進む", async () => {
    await confirmed();
    const waited = await next();
    expect(waited.last).toMatchObject({ step: "ndf", state: "waiting" });
    expect(waited.waitedMs).toBe(NDF_WAIT_MS);
    openNdf();
    expect((await next()).last).toMatchObject({ step: "session" });
    expect(commits()).toHaveLength(1);
  });

  it("用意が失敗していれば、待たずに理由を伝える", async () => {
    await confirmed();
    api.world.preparation = { state: "failed", number: null, problem: "push_refused", text: "remote rejected" };
    expect(await next()).toMatchObject({ waitedMs: 0, last: { step: "ndf", state: "failed", reason: "push_refused: remote rejected" } });
  });

  it(".ndf/ がもうあれば、待たずに次の段へ進む", async () => {
    await confirmed(repo({ paths: ["README.md", ".ndf/project.json"] }));
    await next();
    merge(target(), target().pulls[0]!);
    expect(await next()).toMatchObject({ waitedMs: 0, last: { step: "session" } });
  });

  it.each<[string, () => void]>([
    ["人が Pull Request を閉じている", () => void openNdf({ state: "closed" })],
    [
      "用意の記録が消えた後で、閉じた Pull Request だけが残っている",
      () => {
        openNdf({ state: "closed" });
        api.world.preparation = null;
      },
    ],
  ])("%sなら、待たずに次の段へ進む", async (_, arrange) => {
    await confirmed();
    arrange();
    expect(await next()).toMatchObject({ waitedMs: 0, last: { step: "session" } });
  });
});

describe("セッションを始める PC", () => {
  it("プロジェクトのチームが使えなければ、確かめた後、.ndf/ を待つ前に使えるようにする", async () => {
    api.world.machines[0]!.enabled_team_ids = [OTHER_TEAM];
    await prepared();
    const card = await next();
    expect(api.teamUpdates).toEqual([]);
    press(card);
    const updatesWhileWaiting: number[] = [];
    await next([], () => void updatesWhileWaiting.push(api.teamUpdates.length));
    expect(updatesWhileWaiting[0]).toBe(1);
    expect(api.teamUpdates).toEqual([{ machine_id: MACHINE, team_id: TEAM, use: "on" }]);
  });

  it.each([[null], [[TEAM]]])("もう使えるとき（%j）は、何も変えない", async (enabled) => {
    api.world.machines[0]!.enabled_team_ids = enabled;
    await confirmed();
    openNdf();
    expect((await next()).last).toMatchObject({ step: "session" });
    expect(api.teamUpdates).toEqual([]);
  });

  it("--machine で選んだ PC で始める", async () => {
    await confirmed();
    openNdf();
    await next(["--machine", OTHER_MACHINE]);
    expect(api.created[0]).toMatchObject({ machine_id: OTHER_MACHINE });
  });

  it("選んだ PC が無ければ、何も始めずに止まる", async () => {
    await confirmed();
    openNdf();
    expect(await next(["--machine", MACHINE.replace(/1$/, "9")])).toMatchObject({ code: 1, err: expect.stringContaining("の PC が無い") });
    expect(api.created).toEqual([]);
  });

  it("ミッションのセッションが見つからず、PC が分からなければ、選んでもらう", async () => {
    await confirmed();
    api.world.sessions = [];
    expect(await next()).toMatchObject({ code: 1, err: expect.stringContaining("--machine <PC の ID>") });
    expect(commits()).toEqual([]);
  });

  it("失敗して止まったセッションを、ほかの PC では始め直さない", async () => {
    await confirmed();
    openNdf();
    await next();
    api.world.sessions.at(-1)!.state = "failed";
    expect(await next(["--machine", OTHER_MACHINE])).toMatchObject({ code: 1, err: expect.stringContaining("同じ PC でだけ始め直せる") });
    expect(api.created).toHaveLength(1);
  });
});

describe("渡す先のプロジェクト", () => {
  it("同じリポジトリをメインに持つものが複数あれば止まり、--project で選んだものへ渡す", async () => {
    await prepared();
    const other = PROJECT.replace(/2$/, "3");
    api.world.projects.push({ ...api.world.projects.at(-1)!, project_id: other });
    expect(await next()).toMatchObject({ code: 1, err: expect.stringContaining("プロジェクトが複数ある") });
    expect((await home.recorded(folder)).project_id).toBeUndefined();
    expect((await next(["--project", other])).last).toMatchObject({ destination: { project: { project_id: other } } });
    expect((await home.recorded(folder)).project_id).toBe(other);
  });

  it("まだ無ければ、作る案を出して待つ", async () => {
    await prepared();
    api.world.projects.pop();
    expect((await next()).last).toMatchObject({ step: "project", by: "person", state: "undecided", repository: NAME });
  });
});

describe("最初の Issue と始めの依頼", () => {
  it("担当者を本人にし、印の付いたコミットの文に、文書の場所を足して作る", async () => {
    await confirmed();
    openNdf();
    await next();
    expect(target().issues).toEqual([{ title: "買い物の一覧を作る", text: expect.stringMatching(/^## 受け入れ条件\n\n- \[ \] 品物を足せる\n\n[\s\S]*- `docs\/requirements\.md`\n- `docs\/decisions\.md`/) }]);
    const asked = github.writes.find(({ args }) => args[0] === "issue")!.args;
    expect(asked.slice(asked.indexOf("--assignee"))).toEqual(["--assignee", "@me"]);
  });

  it("分けた Issue は順に作り、先に要る Issue を番号で書く。依頼には全部の番号を入れる", async () => {
    await confirmed(repo(), { ...FILES, "issues/2.md": "# 分け合う\n\nissues/1.md の後に始める\n" });
    openNdf();
    await next();
    expect(target().issues.map(({ title }) => title)).toEqual(["買い物の一覧を作る", "分け合う"]);
    expect(target().issues[1]?.text).toMatch(/^#1 の後に始める/);
    expect(firstMessage()).toContain("`#1` と `#2`");
  });

  it("依頼は、文書のパスと Issue の番号だけを入れた決まった文にする", async () => {
    await confirmed();
    openNdf();
    await next();
    expect(firstMessage()).toBe("`docs/requirements.md` と `docs/decisions.md` を読んでください。`#1` を小さな Issue に分け、計画に入れて始めてください。");
  });

  it("足す文は、カードに出て、本人が確かめたものだけを終わりに付ける", async () => {
    await prepared(repo(), { ...FILES, "message.md": "一覧から始めてください\n" });
    const card = await next();
    expect(card.last?.["files"]).toContain("message.md");
    press(card);
    openNdf();
    await next();
    expect(firstMessage()).toMatch(/始めてください。\n\n一覧から始めてください$/);
  });

  it("Issue の応答が無くても、続きはできていたものを使い、2 つ目を作らない", async () => {
    await confirmed();
    openNdf();
    let late = () => "";
    github.state.onIssue = (make) => {
      late = make;
      throw Object.assign(new Error("時間切れ"), { code: "ETIMEDOUT" });
    };
    expect((await next()).code).toBe(1);
    late();
    expect((await next()).last).toMatchObject({ step: "session", state: "preparing" });
    expect(target().issues).toHaveLength(1);
  });

  it("セッションの応答が無くても、続きは同じ冪等キーで確かめ、2 つ目を始めない", async () => {
    await confirmed();
    openNdf();
    api.world.startReply = () => "lost";
    expect((await next()).code).toBe(1);
    api.world.startReply = () => "ok";
    expect((await next()).last).toMatchObject({ step: "session", state: "preparing" });
    expect(api.created).toHaveLength(1);
    expect(target().issues).toHaveLength(1);
  });

  it("始まったセッションが失敗して止まっていれば、同じセッションを始め直す", async () => {
    await confirmed();
    openNdf();
    await next();
    api.world.sessions.at(-1)!.state = "failed";
    expect((await next()).last).toMatchObject({ step: "session", state: "resuming" });
    expect(api.created).toHaveLength(1);
  });
});

describe("テーマの「渡したもの」", () => {
  const THEME_PATH = "kakei/theme.md";
  const THEME_TEXT = "# 家計を見直す\n\n## 渡したもの\n\n- 前のもの\n\n## 次にすること\n\n- 話す\n";
  const TWO = { ...FILES, "issues/2.md": "# 集計を足す\n\n先に issues/1.md が要る\n" };
  const theme = async () => await home.textOf(THEME_PATH);
  const putTheme = async () => await home.put(folder, { [`../../${THEME_PATH}`]: THEME_TEXT });
  /** 足した行の、日付を除いた文 */
  const added = async () => (await theme()).split("\n").flatMap((line) => /^- \d{4}-\d{2}-\d{2} (.+)$/.exec(line)?.[1] ?? []);
  const rowOf = (number: number) => `${NAME} の Issue: https://github.com/${NAME}/issues/${number}`;

  it("日付・リポジトリ・作った Issue の URL を足し、続きを何度進めても二重に足さず、ほかの文は変えない", async () => {
    await confirmed(repo(), TWO);
    await putTheme();
    openNdf();
    expect((await next()).last).toMatchObject({ step: "session", state: "preparing" });
    const before = await theme();
    expect((await added()).toSorted()).toEqual([rowOf(1), rowOf(2)]);
    expect(before.split("\n").filter((line) => !line.includes(NAME)).join("\n")).toBe(THEME_TEXT);
    await next();
    await next();
    expect(await theme()).toBe(before);
  });

  it("後の Issue を作れずに止まっても、できた Issue は足し、続きは残りだけを足す", async () => {
    await confirmed(repo(), TWO);
    await putTheme();
    openNdf();
    github.state.onIssue = (make) => (target().issues.length === 0 ? make() : "GraphQL: refused");
    expect((await next()).last).toMatchObject({ step: "issues", state: "not_created" });
    expect(await added()).toEqual([rowOf(1)]);
    github.state.onIssue = (make) => make();
    await next();
    expect((await added()).toSorted()).toEqual([rowOf(1), rowOf(2)]);
  });

  it("theme.md が無ければ、足していないことを伝えて、移行は続ける", async () => {
    await confirmed();
    openNdf();
    const { lines, last } = await next();
    expect(lines).toContainEqual({ note: expect.stringContaining("theme.md") });
    expect(last).toMatchObject({ step: "session", state: "preparing" });
  });
});

describe("進みのカード", () => {
  const progress = async () => {
    const { last, err } = await home.cmd(["progress", folder], { gh: github.gh, doFetch: api.doFetch });
    expect(err).toBe("");
    return developmentProgressCard.parse(last);
  };
  const states = async () => Object.fromEntries((await progress()).rows.map(({ kind, state }) => [kind, state])) as Record<DevelopmentProgressKind, string>;
  const REST = { ndf: "not_started", issues: "not_started", session: "not_started", plan: "not_started" };

  it("始めたばかりから開発が始まるまで、7 行がそれぞれの今の状態になる", async () => {
    github = createGithub();
    folder = await home.start("--theme", THEME);
    expect(await states()).toEqual({ repository: "not_started", project: "not_started", documents: "not_started", ...REST });
    await home.cmd(["repository", folder, NAME], { gh: github.gh, doFetch: api.doFetch });
    expect(await states()).toEqual({ repository: "done", project: "create_project", documents: "not_started", ...REST });
    makeProject();
    await home.put(folder, FILES);
    expect(await states()).toEqual({ ...REST, repository: "done", project: "done", documents: "confirm", ndf: "working" });
    press(await next());
    expect(await states()).toMatchObject({ documents: "working", ndf: "working", issues: "not_started" });
    openNdf();
    expect((await progress()).rows.filter(({ state }) => isWaitingForPerson(state))).toEqual([]);
    await next();
    expect(await states()).toEqual({ repository: "done", project: "done", documents: "done", ndf: "done", issues: "done", session: "starting", plan: "unread" });
    api.world.sessions.at(-1)!.state = "running";
    for (const [queue, plan] of [
      [{ items: [], runs: [] }, "not_started"],
      [{ items: [], runs: [], unread: true as const }, "unread"],
      [{ items: ["queued"], runs: ["queued"] }, "planned"],
      [{ items: ["queued"], runs: ["running"] }, "started"],
    ] as const) {
      api.world.queue = { ...queue, items: [...queue.items], runs: [...queue.runs] };
      expect(await states()).toMatchObject({ session: "running", plan });
    }
  });

  it("移った後は、作ったものとセッションを開けて、移した時点の版と行き先が ndf-home の記録に残る", async () => {
    await confirmed();
    openNdf();
    await next();
    const { session_id } = api.world.sessions.at(-1)!;
    const toSession = { to: "session", machine_id: MACHINE, session_id, text: "sample" };
    const { rows } = await progress();
    expect(Object.fromEntries(rows.map(({ kind, links }) => [kind, links]))).toEqual({
      repository: [{ to: "github", url: `https://github.com/${NAME}`, text: NAME }],
      project: [{ to: "project", project_id: PROJECT, text: "買い物" }],
      documents: [{ to: "github", url: `https://github.com/${NAME}/tree/HEAD/docs`, text: "docs/" }],
      ndf: [{ to: "github", url: `https://github.com/${NAME}/tree/HEAD/.ndf`, text: ".ndf/" }],
      issues: [{ to: "github", url: `https://github.com/${NAME}/issues/1`, text: "#1" }],
      session: [toSession],
      plan: [toSession],
    });
    // 後から文書を書き換えても、渡した版は記録のコミットから読める
    await home.put(folder, { "files/docs/requirements.md": "書き換えた後" });
    const record = await home.recorded(folder);
    expect(await home.git("origin.git", "show", `${record.confirmed!.commit}:developments/${folder}/files/docs/requirements.md`)).toBe(REQUIREMENTS);
    expect(record).toMatchObject({ repository: { name: NAME }, project_id: PROJECT, issues: [{ url: `https://github.com/${NAME}/issues/1` }], session: { session_id } });
    expect(await states()).toMatchObject({ documents: "done", issues: "done" });
  });

  it("コードのあるリポジトリでは、文書と .ndf/ の Pull Request のマージを待ち、閉じられた文書は開き直しを待つ", async () => {
    await confirmed(repo({ paths: ["README.md", "src/index.ts"] }));
    await next();
    openNdf();
    expect((await progress()).rows.filter(({ state }) => state === "merge")).toEqual([
      { kind: "documents", state: "merge", links: [{ to: "github", url: `https://github.com/${NAME}/pull/100`, text: "#100" }] },
      { kind: "ndf", state: "merge", links: [{ to: "github", url: `https://github.com/${NAME}/pull/1`, text: "#1" }] },
    ]);
    target().pulls[0]!.state = "closed";
    expect(await states()).toMatchObject({ documents: "reopen" });
  });

  it("README だけでも、ブランチの保護で AI がマージできなければ、人のマージを待つ。確かめるだけで、マージはしない", async () => {
    await confirmed();
    const pull = openNdf({ mergeable_state: "blocked" });
    expect(await states()).toMatchObject({ ndf: "merge" });
    pull.mergeable_state = "clean";
    expect(await states()).toMatchObject({ ndf: "working" });
    expect(pull.merged).toBe(false);
  });

  it("確かめた後に文書を直すと、確認を待つ所に戻る", async () => {
    await confirmed();
    await next();
    await home.put(folder, { "files/docs/decisions.md": `${DECISIONS}\n直した\n` });
    expect(await states()).toMatchObject({ documents: "confirm" });
  });

  it("複数あるプロジェクト・見えないプロジェクト・止まったか失敗したか消えたセッション・消えたリポジトリを、見分けて出す", async () => {
    await prepared();
    api.world.projects.push({ ...api.world.projects.at(-1)!, project_id: PROJECT.replace(/2$/, "3") });
    expect(await states()).toMatchObject({ project: "choose_project" });
    api.world.projects.pop();
    press(await next());
    api.world.projects.pop();
    expect(await states()).toMatchObject({ project: "missing", documents: "not_started" });
    makeProject();
    openNdf();
    await next();
    for (const state of ["stopped", "failed"]) {
      api.world.sessions.at(-1)!.state = state;
      expect(await states()).toMatchObject({ session: state });
    }
    api.world.sessions.pop();
    expect(await states()).toMatchObject({ session: "deleted", plan: "not_started" });
    target().id = 99;
    expect(await states()).toMatchObject({ repository: "missing" });
  });

  it("記録も外も変えない。読めなければ、無いとせずに止まる", async () => {
    await confirmed();
    openNdf();
    const now = async () => [await home.git("origin.git", "rev-parse", "main"), github.writes.length];
    const before = await now();
    await progress();
    expect(await now()).toEqual(before);
    const broken = await home.cmd(["progress", folder], { gh: github.gh, doFetch: async () => await Promise.reject(new TypeError("fetch failed")) });
    expect(broken).toMatchObject({ code: 1, last: null });
    expect(await home.cmd(["progress", "2026-01-01-none"], { gh: github.gh, doFetch: api.doFetch })).toMatchObject({ code: 1, last: null });
  });
});

describe("使い方", () => {
  it("コマンドを付けずに実行すると、development が、4 つのサブコマンドと使う場所の説明と一緒に載っている", async () => {
    const { io, out, err } = fakeIo({ home: home.root });
    await main([], {}, { io, uid: 1000 });
    const line = [...out, ...err].join("\n").split("\n").find((text) => /^\s+development\b/.test(text));
    expect(line).toContain("development start|repository|next|progress");
    expect(line).toContain("ミッションのセッションのコンテナの中で");
  });
});
