import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { readRequirementsFile } from "@nd-factory/core/requirements-file";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { onboardingCommand } from "../src/onboarding-command.ts";
import { issueTextOf, withHandedIssue } from "../src/development-issue.ts";

// 要件の案から、最初の Issue と開発のセッションを 1 つずつ作る所（docs/nd-factory/onboarding.md の「作り始める」）

const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const [PROJECT, MACHINE, OTHER_MACHINE] = [id("prj", "a001"), id("mch", "b001"), id("mch", "b002")];
const REPOSITORY = "acme-user/my-game";
const HEADINGS = { what: "作るもの", usage: "遊び方", first: "最初に作る範囲", later: "後で足すもの" };
const BODY = "## 作るもの\n\n岩をよけるゲーム\nねこが主役\n\n## 遊び方\n\nぶつかるまで続ける\n\n## 最初に作る範囲\n\n- ねこが動く\n- ぶつかると終わる\n\n## 後で足すもの\n\n- 音を付ける\n";
const FROM_CARD = `この要件で作り始めてください。\n\n${BODY.replace("ねこが動く", "ねこが左右に動く")}`;

let root: string;
const path = () => join(root, "requirements.md");
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-onboarding-start-"));
  await mkdir(join(root, "mission"));
  await writeFile(join(root, "mission", "api"), "https://api.example.com");
  await writeFile(join(root, "mission", "header"), "Authorization: Bearer example-proof\n");
  await writeFile(join(root, "theme.md"), "---\nid: thm_1\nstatus: active\n---\n\n# ねこのゲーム\n\n## ねらい\n\n遊ぶ\n\n## 渡したもの\n");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

type Outside = { gh?: CommandRunner; doFetch?: typeof fetch };
const cmd = async (args: readonly string[], input = "", { gh = async () => { throw new Error("gh は使わない"); }, doFetch }: Outside = {}) => {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (line: string) => void out.push(line), err: (line: string) => void err.push(line), stdin: Readable.from([input]), env: { ND_SECRETS: root } };
  const code = await onboardingCommand(args, io, gh, doFetch);
  return { code, err: err.join("\n"), last: out.length === 0 ? null : (JSON.parse(out.at(-1) ?? "") as Record<string, unknown>) };
};
const kept = async () => readRequirementsFile(await readFile(path(), "utf8"));

/** GitHub の代わり。issues は、できた Issue の文。create が、作成の 1 回ごとの起き方を決める */
const github = (create: (made: () => string) => string = (made) => made()) => {
  const issues: { title: string; text: string }[] = [];
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
  const gh: CommandRunner = async (args, opts) => {
    if (args[0] === "issue") {
      const make = () => {
        issues.push({ title: args[args.indexOf("--title") + 1] ?? "", text: opts?.input ?? "" });
        return `https://github.com/${REPOSITORY}/issues/${issues.length}`;
      };
      const reply = create(make);
      return reply.startsWith("https://") ? ok(`${reply}\n`) : { code: 1, stdout: "", stderr: reply };
    }
    if (args[0] === "repo") return ok("");
    if (args.some((arg) => arg.includes("/issues?"))) {
      const mark = /contains\("(.*?)"\)/.exec(args.at(-1) ?? "")?.[1] ?? "印が無い";
      return ok(issues.flatMap(({ text }, i) => (text.includes(mark) ? [`https://github.com/${REPOSITORY}/issues/${i + 1}\n`] : [])).join(""));
    }
    return { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
  };
  return { gh, issues };
};

/** 聞き取りを終え、要件の案を出した所まで進める。look は「おまかせ」 */
async function reviewed(gh: CommandRunner) {
  await cmd(["start", root, "browser-game"]);
  await cmd(["repository", path(), REPOSITORY], "", { gh });
  const answers = Object.fromEntries(["play", "look", "control", "goal", "save", "share"].map((q) => [q, { text: `${q} の答え`, ai: q === "look" }]));
  await cmd(["answer", path()], JSON.stringify({ answers }));
  await cmd(["finish", path(), "user"], JSON.stringify({ decided: { probes: [{ viewpoint: "size", question: "ステージは 1 つにしますか", text: "1 つにする" }] } }));
  return await cmd(["draft", path()], BODY);
}

describe("onboarding draft", () => {
  it("4 つの見出しの文を残し、AI が決めたことを、本人が選んだ答えと分けて出す", async () => {
    const { last } = await reviewed(github().gh);
    expect(last).toEqual({
      card: "onboarding_requirements",
      headings: HEADINGS,
      body: { what: "岩をよけるゲーム\nねこが主役", usage: "ぶつかるまで続ける", first: ["ねこが動く", "ぶつかると終わる"], later: ["音を付ける"] },
      ai_decided: [expect.stringContaining("look の答え"), "ステージは 1 つにしますか: 1 つにする"],
      repository: REPOSITORY,
    });
    // 標準入力が空なら、残した案をもう一度出す
    expect((await cmd(["draft", path()])).last).toEqual(last);
  });

  it("聞き取りの途中では出さない", async () => {
    await cmd(["start", root, "browser-game"]);
    expect((await cmd(["draft", path()], BODY)).code).toBe(1);
  });
});

describe("onboarding issue", () => {
  it("カードで直した文のまま Issue を作り、decided にして、theme.md に URL を残す", async () => {
    const { gh, issues } = github();
    await reviewed(gh);
    const { last } = await cmd(["issue", path()], FROM_CARD, { gh });
    const url = `https://github.com/${REPOSITORY}/issues/1`;
    expect(last).toEqual({ state: "created", url });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.title).toBe("岩をよけるゲーム");
    expect(issues[0]?.text).toContain("## 受け入れ条件\n\n- [ ] ねこが左右に動く\n- [ ] ぶつかると終わる\n");
    const file = await kept();
    expect(file.meta).toMatchObject({ state: "decided", issue: { url } });
    expect(file.body.first).toEqual(["ねこが左右に動く", "ぶつかると終わる"]);
    expect(await readFile(join(root, "theme.md"), "utf8")).toMatch(/## 渡したもの\n\n- \d{4}-\d{2}-\d{2} .*\/issues\/1\n$/);
    // もう一度実行しても、2 つ目を作らない
    expect((await cmd(["issue", path()], FROM_CARD, { gh })).last).toEqual({ state: "created", url });
    expect(issues).toHaveLength(1);
  });

  it("作成が断られたら、リポジトリと案を残して理由を出し、もう一度実行すると Issue だけを作る", async () => {
    let refused = true;
    const { gh, issues } = github((make) => (refused ? "GraphQL: Issues are disabled" : make()));
    await reviewed(gh);
    expect((await cmd(["issue", path()], FROM_CARD, { gh })).last).toEqual({ state: "not_created", reason: "GraphQL: Issues are disabled" });
    expect((await kept()).meta).toMatchObject({ state: "reviewing", repository: { name: REPOSITORY, created: true } });
    refused = false;
    expect((await cmd(["issue", path()], "", { gh })).last).toMatchObject({ state: "created" });
    expect(issues).toHaveLength(1);
    // 断られる前に直した文も残っている
    expect(issues[0]?.text).toContain("ねこが左右に動く");
  });

  it("応答が無くても、できていればそれを使い、作り直さない", async () => {
    const { gh, issues } = github((make) => {
      make();
      throw Object.assign(new Error("gh が時間内に終わりませんでした"), { code: "ETIMEDOUT" });
    });
    await reviewed(gh);
    expect((await cmd(["issue", path()], FROM_CARD, { gh })).last).toMatchObject({ state: "created" });
    expect(issues).toHaveLength(1);
  });

  it("応答が無く、まだ見つからなければ分からないと伝え、後からできていたら次の実行で使う", async () => {
    let late = () => "";
    const { gh, issues } = github((make) => {
      late = make;
      throw Object.assign(new Error("gh が時間内に終わりませんでした"), { code: "ETIMEDOUT" });
    });
    await reviewed(gh);
    const first = await cmd(["issue", path()], FROM_CARD, { gh });
    expect(first).toMatchObject({ code: 1, last: null });
    expect(first.err).toContain("分からない");
    late();
    expect((await cmd(["issue", path()], FROM_CARD, { gh })).last).toMatchObject({ state: "created" });
    expect(issues).toHaveLength(1);
  });

  it("リポジトリか theme.md が無ければ、GitHub へ頼まない", async () => {
    const { gh, issues } = github();
    await reviewed(gh);
    await rm(join(root, "theme.md"));
    expect((await cmd(["issue", path()], FROM_CARD, { gh })).code).toBe(1);
    expect(issues).toEqual([]);
  });

  it("題は「作るもの」の 1 行目で、GitHub の上限の長さで切る", () => {
    const { title } = issueTextOf({ what: `${"あ".repeat(300)}\n2 行目`, usage: "", first: ["a"], later: [] }, HEADINGS, "k");
    expect(title).toBe("あ".repeat(256));
  });

  it("theme.md の「渡したもの」に足す。同じ URL は 2 度書かず、節が無ければ終わりに足す", () => {
    const url = `https://github.com/${REPOSITORY}/issues/1`;
    const added = withHandedIssue("# 名前\n\n## 渡したもの\n\n- 前のもの\n\n## ほか\n", url, "2026-01-02");
    expect(added).toBe(`# 名前\n\n## 渡したもの\n\n- 2026-01-02 最初の Issue: ${url}\n- 前のもの\n\n## ほか\n`);
    expect(withHandedIssue(added, url, "2026-01-03")).toBe(added);
    // 番号の頭が同じ別の Issue は、書いてあると数えない
    expect(withHandedIssue(added.replaceAll("/issues/1", "/issues/12"), url, "2026-01-03")).toContain(`${url}\n`);
    expect(withHandedIssue("# 名前\n", url, "2026-01-02")).toBe(`# 名前\n\n## 渡したもの\n\n- 2026-01-02 最初の Issue: ${url}\n`);
  });
});

describe("onboarding session", () => {
  type Row = { machine_id: string; session_id: string; state: string; problem: { code: string; text: string } | null };
  /** API の代わり。同じ冪等キーには、断ったものも含めて前の結果を返す（本物と同じ）。reply が、作成の 1 回ごとの起き方を決める */
  const api = (reply: () => "ok" | "lost" | string = () => "ok") => {
    const rows: Row[] = [];
    const created: Record<string, unknown>[] = [];
    const settled = new Map<string, unknown>();
    const calls: string[] = [];
    const doFetch = (async (input: string, init: RequestInit) => {
      const route = new URL(input).pathname.replace("/v1/session_containers/", "");
      calls.push(route);
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer example-proof");
      const [item] = JSON.parse(String(init.body)) as [Record<string, string>];
      const answer = (result: unknown) => new Response(JSON.stringify([result]), { status: 200 });
      if (route === "list") return answer({ ok: true, items: rows.map((row) => ({ ...LISTED, ...row })), next_cursor: null });
      if (route === "resume") {
        const row = rows.find(({ session_id }) => session_id === item["session_id"])!;
        Object.assign(row, { state: "resuming", problem: null });
        return answer({ ok: true, item: { session_id: row.session_id, state: row.state } });
      }
      const key = item["idempotency_key"] ?? "";
      if (settled.has(key)) return answer(settled.get(key));
      const how = reply();
      if (how !== "ok" && how !== "lost") {
        const refusal = { ok: false, status: 409, reason: how };
        settled.set(key, refusal);
        return answer(refusal);
      }
      const row: Row = { machine_id: item["machine_id"] ?? "", session_id: id("ses", `c00${rows.length + 1}`), state: "preparing", problem: null };
      rows.push(row);
      created.push(item);
      settled.set(key, { ok: true, item: { session_id: row.session_id, state: row.state } });
      if (how === "lost") throw new TypeError("fetch failed");
      return answer(settled.get(key));
    }) as unknown as typeof fetch;
    return { doFetch, rows, created, calls };
  };
  const LISTED = {
    project_id: PROJECT,
    repository: REPOSITORY,
    branch: null,
    name: "my-game",
    short_id: null,
    repository_facts: null,
    continued_run: null,
    dismissed_runs: [],
    dismissed_items: [],
    consultation: null,
    step: null,
    unsaved: null,
    created_at: "2026-01-02T23:00:00.000Z",
    updated_at: "2026-01-02T23:59:00.000Z",
  };
  const decided = async () => {
    const { gh, issues } = github();
    await reviewed(gh);
    await cmd(["issue", path()], FROM_CARD, { gh });
    return issues;
  };
  const session = async (doFetch: typeof fetch, ...target: string[]) => await cmd(["session", path(), ...target], "", { doFetch });

  it("Issue を分けて計画に入れるよう頼む文を渡して 1 つだけ始め、もう一度実行しても増やさない", async () => {
    await decided();
    const { doFetch, created } = api();
    expect((await session(doFetch)).last).toEqual({ state: "none" });
    expect((await session(doFetch, PROJECT, MACHINE)).last).toMatchObject({ state: "preparing", session_id: id("ses", "c001") });
    expect(created).toEqual([expect.objectContaining({ project_id: PROJECT, machine_id: MACHINE, repository: REPOSITORY, first_message: expect.stringMatching(/Issue #1（https:.*\/issues\/1）を小さな Issue に分け、計画に入れて/) })]);
    expect((await session(doFetch, PROJECT, MACHINE)).last).toMatchObject({ state: "preparing", session_id: id("ses", "c001") });
    expect(created).toHaveLength(1);
  });

  it("始められないと断られたら、Issue は残し、空いた後の実行でセッションだけを始める", async () => {
    const issues = await decided();
    let refusal: string | null = "session_containers_full";
    const { doFetch, created } = api(() => refusal ?? "ok");
    expect((await session(doFetch, PROJECT, MACHINE)).last).toEqual({ state: "not_started", reason: "session_containers_full" });
    expect((await kept()).meta).toMatchObject({ state: "decided", issue: { url: expect.any(String) } });
    refusal = null;
    expect((await session(doFetch, PROJECT, MACHINE)).last).toMatchObject({ state: "preparing" });
    expect(created).toHaveLength(1);
    expect(issues).toHaveLength(1);
  });

  it("メモリが足りずに途中で失敗したら、理由を出し、同じ PC では同じセッションを始め直す", async () => {
    const issues = await decided();
    const { doFetch, rows, created } = api();
    await session(doFetch, PROJECT, MACHINE);
    Object.assign(rows[0]!, { state: "failed", problem: { code: "container_failed", text: "cannot allocate memory" } });
    expect((await session(doFetch)).last).toMatchObject({ state: "failed", problem: { text: "cannot allocate memory" } });
    expect((await session(doFetch, PROJECT, MACHINE)).last).toMatchObject({ state: "resuming", session_id: id("ses", "c001") });
    expect(created).toHaveLength(1);
    expect(issues).toHaveLength(1);
  });

  it("失敗の後にほかの PC を選ぶと、その PC で始める", async () => {
    await decided();
    const { doFetch, rows, created } = api();
    await session(doFetch, PROJECT, MACHINE);
    Object.assign(rows[0]!, { state: "failed", problem: { code: "container_failed", text: "cannot allocate memory" } });
    expect((await session(doFetch, PROJECT, OTHER_MACHINE)).last).toMatchObject({ state: "preparing", machine_id: OTHER_MACHINE });
    expect(created.map((item) => item["machine_id"])).toEqual([MACHINE, OTHER_MACHINE]);
  });

  it("応答が無ければ、次の実行が同じ冪等キーで確かめ、2 つ目を始めない。確かめるまでほかの PC では始めない", async () => {
    await decided();
    let lost = true;
    const { doFetch, created } = api(() => (lost ? "lost" : "ok"));
    expect((await session(doFetch, PROJECT, MACHINE)).code).toBe(1);
    lost = false;
    expect((await session(doFetch, PROJECT, OTHER_MACHINE)).code).toBe(1);
    expect((await session(doFetch, PROJECT, MACHINE)).last).toMatchObject({ state: "preparing", session_id: id("ses", "c001") });
    expect(created).toHaveLength(1);
  });

  // 現状固定: 状態を読むだけの実行と、断られ方ごとの答え
  it("何も頼んでいなければ、API を呼ぶ証明が無くても none を返す", async () => {
    await decided();
    await rm(join(root, "mission"), { recursive: true });
    const { doFetch, calls } = api();
    expect(await session(doFetch)).toMatchObject({ code: 0, last: { state: "none" } });
    expect(calls).toEqual([]);
  });

  it("始めたセッションが一覧から消えていれば、none を返す", async () => {
    await decided();
    const { doFetch, rows } = api();
    await session(doFetch, PROJECT, MACHINE);
    rows.length = 0;
    expect((await session(doFetch)).last).toEqual({ state: "none" });
  });

  it("始め直しを断られたら、その理由を返す", async () => {
    await decided();
    const { doFetch, rows } = api();
    await session(doFetch, PROJECT, MACHINE);
    Object.assign(rows[0]!, { state: "failed" });
    const refusing = (async (input: string, init: RequestInit) =>
      input.endsWith("/resume") ? new Response(JSON.stringify([{ ok: false, status: 409, reason: "session_containers_full" }]), { status: 200 }) : await doFetch(input, init)) as unknown as typeof fetch;
    expect((await session(refusing, PROJECT, MACHINE)).last).toEqual({ state: "not_started", reason: "session_containers_full" });
  });

  it("応答の無かった後は、ほかのプロジェクトでも始めない", async () => {
    await decided();
    const { doFetch } = api(() => "lost");
    await session(doFetch, PROJECT, MACHINE);
    const other = await session(doFetch, id("prj", "a002"), MACHINE);
    expect(other).toMatchObject({ code: 1, last: null });
    expect(other.err).toContain(`onboarding session <ファイル> ${PROJECT} ${MACHINE} で確かめる`);
  });

  it("前の作成がまだ終わっていなければ、キーを残して待つよう伝える", async () => {
    await decided();
    const { doFetch } = api(() => "in_progress");
    const first = await session(doFetch, PROJECT, MACHINE);
    expect(first).toMatchObject({ code: 1, last: null });
    expect(first.err).toContain("前に頼んだ作成がまだ終わっていない（in_progress）");
    expect((await kept()).meta.session).toMatchObject({ project_id: PROJECT, machine_id: MACHINE, key: expect.any(String) });
  });

  it("Issue がまだ無ければ始めない", async () => {
    await reviewed(github().gh);
    const { doFetch, calls } = api();
    expect((await session(doFetch, PROJECT, MACHINE)).code).toBe(1);
    expect(calls).toEqual([]);
  });
});
