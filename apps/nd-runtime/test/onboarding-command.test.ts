import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRequirementsFile } from "@nd-factory/core/requirements-file";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { onboardingDefinitions } from "../src/onboarding-command.ts";
import { createHome } from "./development-world.ts";

// ミッションのセッションの AI が requirements.md を書く口と、その使い方の案内（docs/nd-factory/onboarding.md の「NDF との分担」）

// AI の行いを縛る文。「変わらない」「まだ無い」のような事実の「ない」には当てない
const BINDING = /しない|書かない|聞かない|問わない|使わない|触らない|直さない|出さない|従わない|待たない|聞いてから|確かめてから/;
const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));

let home: Awaited<ReturnType<typeof createHome>>;
let root: string;
beforeEach(async () => {
  home = await createHome();
  root = join(home.root, "home", "themes", "2026-01-02-game");
  await mkdir(root, { recursive: true });
});
afterEach(async () => {
  await home.remove();
});

const cmd = async (args: readonly string[], input = "", gh?: CommandRunner) => {
  const { code, lines, last, err } = await home.onboard(args, input, gh === undefined ? {} : { gh });
  return { code, out: lines, err: err === "" ? [] : [err], last };
};

const answers = (ids: readonly string[]) => JSON.stringify({ answers: Object.fromEntries(ids.map((id) => [id, { text: `${id} の答え`, ai: false }])) });

describe("onboarding のコマンド", () => {
  it("start で requirements.md を作り、定義の順の初めの問いを、その言語の文で出す", async () => {
    const { code, last } = await cmd(["start", root, "browser-game"]);
    expect(code).toBe(0);
    expect(last).toMatchObject({ step: "ask", number: 1, total: 6 });
    const questions = last?.["questions"] as { id: string; text: string; options: { label: string }[] }[];
    expect(questions.map((q) => q.id)).toEqual(["play", "look", "control", "goal"]);
    expect(questions[0]).toMatchObject({ text: "どんな遊びにしますか", options: expect.arrayContaining([expect.objectContaining({ label: "よける" })]) });
    const file = readRequirementsFile(await readFile(join(root, "requirements.md"), "utf8"));
    expect(file.meta).toEqual({ scenario: "browser-game", version: 1, state: "asking", answers: {}, probes: [] });
  });

  it.each([
    [[]],
    [["start"]],
    [["start", "a"]],
    [["start", "a", "browser-game", "b"]],
    [["next", "a", "b"]],
    [["answer", "a", "b"]],
    [["finish", "a"]],
    [["finish", "a", "limit", "b"]],
    [["repository", "a", "later", "b"]],
    [["draft", "a", "b"]],
    [["begin", "a", "b"]],
    [["begin", "a", "--project", "b"]],
    [["begin", "a", "--machine"]],
    [["unknown", "a"]],
    [["toString", "a"]],
  ])("形の違う呼び方 %j は、使い方を出して 2 で終わる", async (args) => {
    expect(await cmd(args)).toMatchObject({ code: 2, out: [], err: [expect.stringMatching(/^onboarding start /)] });
  });

  it("ある requirements.md を start で作り直さない", async () => {
    await cmd(["start", root, "browser-game"]);
    expect((await cmd(["start", root, "browser-game"])).code).toBe(1);
  });

  it("答えを書くと、会話が消えても next が答えていない問いから続ける", async () => {
    const path = join(root, "requirements.md");
    await cmd(["start", root, "browser-game"]);
    expect((await cmd(["answer", path], answers(["play", "look", "control"]))).code).toBe(0);
    const { last } = await cmd(["next", path]);
    expect(last).toMatchObject({ step: "ask", number: 4 });
    expect((last?.["questions"] as { id: string }[]).map((q) => q.id)).toEqual(["goal", "save", "share"]);
  });

  it("定義の問いが済むと掘り下げの観点を出し、上限で review を出し、finish limit で要件の案の状態にする", async () => {
    const path = join(root, "requirements.md");
    await cmd(["start", root, "browser-game"]);
    const done = await cmd(["answer", path], answers(["play", "look", "control", "goal", "save", "share"]));
    expect(done.last).toMatchObject({ step: "probe", asked: 0, limit: 5, viewpoints: expect.arrayContaining([expect.objectContaining({ viewpoint: "size" })]) });
    for (let i = 0; i < 5; i += 1) await cmd(["answer", path], JSON.stringify({ probe: { viewpoint: "gap", question: `問い ${i}`, text: `答え ${i}`, ai: false } }));
    expect((await cmd(["next", path])).last).toEqual({ step: "review" });
    const left = { viewpoint: "size", question: "最初はステージ 1 つにしますか", text: "1 つにする" };
    expect((await cmd(["finish", path, "limit"], JSON.stringify({ decided: { probes: [left] } }))).code).toBe(0);
    const file = readRequirementsFile(await readFile(path, "utf8"));
    expect(file.meta.state).toBe("reviewing");
    expect(file.meta.probes.at(-1)).toEqual({ ...left, ai: true });
  });

  it("答えに秘密の形の文字があっても、断らずに requirements.md に書く。標準出力とエラーの出力には出さない（#2823）", async () => {
    // 作り物の秘密の形の値
    const secret = "ghp_" + "Z".repeat(36);
    const path = join(root, "requirements.md");
    await cmd(["start", root, "browser-game"]);
    const answered = await cmd(["answer", path], JSON.stringify({ answers: { play: { text: secret, ai: false } } }));
    expect(answered.code).toBe(0);
    expect(readRequirementsFile(await readFile(path, "utf8")).meta.answers["play"]).toMatchObject({ text: secret });
    expect(JSON.stringify([answered.out, answered.err])).not.toContain(secret);
  });

  it("形の違う入力と、知らないシナリオは書かない", async () => {
    expect((await cmd(["start", root, "racing"])).code).toBe(1);
    await cmd(["start", root, "browser-game"]);
    expect((await cmd(["answer", join(root, "requirements.md")], "{}")).code).toBe(1);
    expect((await cmd(["finish", join(root, "requirements.md"), "later"])).code).toBe(2);
    expect((await cmd(["next"])).code).toBe(2);
  });
});

describe("onboarding repository", () => {
  /** GitHub の代わり。リポジトリの名前から、非公開かどうか */
  const github = (repos: Record<string, boolean>, over: { orgs?: string[]; create?: (name: string) => { code: number; stderr: string } | null } = {}) => {
    const made: string[][] = [];
    const reply = (code: number, stdout = "", stderr = "") => ({ code, stdout, stderr });
    const gh: CommandRunner = async (args) => {
      if (args[0] === "repo") {
        made.push([...args]);
        const name = args[2] ?? "";
        const refused = over.create?.(name) ?? null;
        if (refused !== null) return reply(refused.code, "", refused.stderr);
        repos[name] = args.includes("--private");
        return reply(0, `https://github.com/${name}`);
      }
      if (args[1] === "user") return reply(0, "acme-user\n");
      if (args[1]?.startsWith("user/memberships")) return reply(0, (over.orgs ?? []).map((org) => `${org}\n`).join(""));
      if (args[1]?.includes("/git/trees/")) return reply(0, JSON.stringify({ truncated: false, files: [{ path: "README.md", sha: "0" }] }));
      const name = (args[1] ?? "").replace("repos/", "");
      const found = repos[name];
      return found === undefined ? reply(1, "", "gh: Not Found (HTTP 404)") : reply(0, JSON.stringify({ id: 7, name, visibility: found ? "private" : "public", can_push: true, default_branch: "main", created_at: "2026-01-02T00:00:00Z" }));
    };
    return { gh, made, repos };
  };
  const path = () => join(root, "requirements.md");
  const repository = async (gh: CommandRunner, ...args: string[]) => await cmd(["repository", path(), ...args], "", gh);
  /** 移行の記録に残したリポジトリ */
  const kept = async () => (await home.recorded("2026-01-02-game-onboarding")).repository;
  beforeEach(async () => void (await cmd(["start", root, "browser-game"])));

  it("持ち主ごとに、シナリオの仮の名前の空いている番号と、「あとで作る」を出す", async () => {
    const { gh, made } = github({ "acme-user/my-game": true, "acme-user/my-game-2": false }, { orgs: ["acme"] });
    expect((await repository(gh)).last).toEqual({ state: "undecided", options: ["acme-user/my-game-3", "acme/my-game", "あとで作る"] });
    expect(made).toEqual([]);
  });

  it("「あとで作る」を選ぶと何も作らず、問いへ進め、後から作れる", async () => {
    const { gh, made } = github({});
    expect((await repository(gh, "later")).last).toEqual({ state: "later" });
    expect(readRequirementsFile(await readFile(path(), "utf8")).meta.repository).toBe("later");
    expect(made).toEqual([]);
    expect((await cmd(["next", path()])).last).toMatchObject({ step: "ask", number: 1 });
    expect((await repository(gh)).last).toMatchObject({ state: "later", options: ["acme-user/my-game", "あとで作る"] });
    expect((await repository(gh, "acme-user/my-game")).last).toEqual({ state: "created", repository: "acme-user/my-game" });
  });

  it("README を入れた private のリポジトリを、空いている番号を付けて作り、もう一度打っても 2 つ目を作らない", async () => {
    const { gh, made } = github({ "acme-user/my-game": true });
    const created = { state: "created", repository: "acme-user/my-game-2" };
    expect((await repository(gh, "acme-user/my-game")).last).toEqual(created);
    expect((await repository(gh, "acme-user/my-game")).last).toEqual(created);
    expect((await repository(gh)).last).toEqual(created);
    expect(made).toEqual([["repo", "create", "acme-user/my-game-2", "--private", "--add-readme"]]);
    expect(await kept()).toEqual({ name: "acme-user/my-game-2", id: 7, made: true });
  });

  it("作った直後に止まっても、次はできたリポジトリを使い、2 つ目を作らない", async () => {
    const { gh, made, repos } = github({});
    const stopped: CommandRunner = async (args) => {
      const result = await gh(args);
      if (args[0] === "repo") throw new Error("時間切れ");
      return result;
    };
    expect((await repository(stopped, "acme-user/my-game")).code).toBe(1);
    expect(await kept()).toEqual({ name: "acme-user/my-game", made: true });
    expect((await repository(gh, "acme-user/my-game")).last).toEqual({ state: "created", repository: "acme-user/my-game" });
    expect(made).toHaveLength(1);
    expect(Object.keys(repos)).toEqual(["acme-user/my-game"]);
  });

  it("gh で作れなければ名前と理由を出し、本人が GitHub で作った後は、それを使う", async () => {
    const { gh, made, repos } = github({}, { create: () => ({ code: 1, stderr: "GraphQL: acme-user cannot create a repository for acme" }) });
    expect((await repository(gh, "acme/my-game")).last).toEqual({ state: "not_created", repository: "acme/my-game", reason: expect.stringContaining("cannot create") });
    repos["acme/my-game"] = true;
    expect((await repository(gh, "acme/my-game")).last).toEqual({ state: "created", repository: "acme/my-game" });
    expect(made).toHaveLength(1);
  });

  it("本人が GitHub で公開にして作っていれば、使わずに知らせる", async () => {
    const { gh, repos } = github({}, { create: () => ({ code: 1, stderr: "forbidden" }) });
    await repository(gh, "acme/my-game");
    repos["acme/my-game"] = false;
    const { code, err } = await repository(gh, "acme/my-game");
    expect(code).toBe(1);
    expect(err.join()).toContain("公開になっている");
    expect(await kept()).toEqual({ name: "acme/my-game", made: true });
  });

  it("見えないリポジトリが同じ名前を使っていれば、次の番号で作る", async () => {
    const { gh } = github({}, { create: (name) => (name === "acme/my-game" ? { code: 1, stderr: "GraphQL: Name already exists on this account" } : null) });
    expect((await repository(gh, "acme/my-game")).last).toEqual({ state: "created", repository: "acme/my-game-2" });
  });

  it("GitHub を確かめられないときと、名前の形が違うときは、作らない", async () => {
    const { gh, made } = github({});
    const offline: CommandRunner = async () => ({ code: 1, stdout: "", stderr: "error connecting to api.github.com" });
    expect((await repository(offline, "acme-user/my-game")).code).toBe(1);
    expect((await repository(gh, "my game")).code).toBe(1);
    expect(made).toEqual([]);
    expect(await kept()).toBeUndefined();
  });
});

describe("ミッションのセッションの案内", () => {
  const guide = async (placed: boolean): Promise<string> => {
    const mission = join(root, "mission");
    const definitions = join(root, "onboarding.json");
    await writeFile(mission, "mission/ses_1\n");
    if (placed) await writeFile(definitions, onboardingDefinitions());
    const script = `source <(sed -n '/^onboarding_guide()/,/^}/p;/^development_guide()/,/^}/p;/^consult_guide()/,/^}/p' "${SCRIPT}"); mission="${mission}"; onboarding="${definitions}"; work="${root}"; consult_guide thm_1 no ""`;
    return await new Promise((resolve, reject) => execFile("bash", ["-c", script], (error, stdout) => (error === null ? resolve(stdout) : reject(error))));
  };

  it("定義が置かれていれば、問いの順・掘り下げの終わり方・続け方を伝え、行いを縛る文を書かない（#2823）", async () => {
    const text = await guide(true);
    expect(text).toContain("onboarding start");
    expect(text).toContain("finish <ファイル> none");
    expect(text).not.toMatch(BINDING);
    expect(text).toContain("答えていない問いから続ける");
  });

  it("作り始めるときに確定を待つのは、プロジェクトを作る案だけで、リポジトリ・Issue・セッションは AI が直に作ると伝える（#2429）", async () => {
    const lines = (await guide(true)).split("\n");
    const start = lines.findIndex((line) => line.includes("オンボーディングである"));
    const onboarding = lines.slice(start);
    const waiting = onboarding.filter((line) => line.includes("確定"));
    expect(waiting).toEqual([expect.stringContaining("project_create")]);
    const begin = onboarding.findIndex((line) => line.includes("この要件で作り始めてください"));
    expect(onboarding[begin]).toMatch(/onboarding begin <ファイル> .*直に作られ/);
    expect(onboarding.slice(begin).filter((line) => line.startsWith("  - ") && line.includes("onboarding repository") && line.includes("直に"))).toHaveLength(1);
  });

  it("会話で作り始めると言われたら、カードを出して「作り始める」を押してもらうと伝える（#3767）", async () => {
    expect(await guide(true)).toMatch(/利用者が会話で作り始めると言ったときは、.*onboarding begin <ファイル> を実行する。カードが出るので、「作り始める」を押してもらう/);
  });

  it("定義が置かれていなければ、オンボーディングの案内を足さない", async () => {
    expect(await guide(false)).not.toContain("onboarding start");
  });

  it("置く定義は、開始のページと同じシナリオと上限を持つ", () => {
    const placed = JSON.parse(onboardingDefinitions()) as { limits: { probes: { standard: number } }; scenarios: { id: string }[] };
    expect(placed.scenarios.map((s) => s.id)).toEqual(["browser-game", "phone-game", "free"]);
    expect(placed.limits.probes.standard).toBe(5);
  });
});
