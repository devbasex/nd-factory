import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { readRequirementsFile } from "@nd-factory/core/requirements-file";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onboardingCommand, onboardingDefinitions } from "../src/onboarding-command.ts";
import { SECRET_SAMPLES } from "../../../packages/core/test/fixtures/secrets.ts";

// ミッションのセッションの AI が requirements.md を書く口と、その使い方の案内（docs/nd-factory/onboarding.md の「NDF との分担」）

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-onboarding-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const cmd = async (args: readonly string[], input = "") => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await onboardingCommand(args, { out: (line) => out.push(line), err: (line) => err.push(line), stdin: Readable.from([input]) });
  return { code, out, err, last: out.length === 0 ? null : (JSON.parse(out.at(-1) ?? "") as Record<string, unknown>) };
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

  it("秘密の形の文字がある答えは書かず、値を出さずに 1 で終わる", async () => {
    const path = join(root, "requirements.md");
    await cmd(["start", root, "browser-game"]);
    const before = await readFile(path, "utf8");
    const secret = SECRET_SAMPLES["github_personal_token"] ?? "";
    const { code, err } = await cmd(["answer", path], JSON.stringify({ answers: { play: { text: `token は ${secret}`, ai: false } } }));
    expect(code).toBe(1);
    expect(err.join("\n")).toMatch(/秘密の形/);
    expect(err.join("\n")).not.toContain(secret);
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("形の違う入力と、知らないシナリオは書かない", async () => {
    expect((await cmd(["start", root, "racing"])).code).toBe(1);
    await cmd(["start", root, "browser-game"]);
    expect((await cmd(["answer", join(root, "requirements.md")], "{}")).code).toBe(1);
    expect((await cmd(["finish", join(root, "requirements.md"), "later"])).code).toBe(2);
    expect((await cmd(["next"])).code).toBe(2);
  });
});

describe("ミッションのセッションの案内", () => {
  const guide = async (placed: boolean): Promise<string> => {
    const mission = join(root, "mission");
    const definitions = join(root, "onboarding.json");
    await writeFile(mission, "mission/ses_1\n");
    if (placed) await writeFile(definitions, onboardingDefinitions());
    const script = `source <(sed -n '/^issue_assignee_guide=/p;/^onboarding_guide()/,/^}/p;/^consult_guide()/,/^}/p' "${SCRIPT}"); mission="${mission}"; onboarding="${definitions}"; work="${root}"; consult_guide thm_1 no ""`;
    return await new Promise((resolve, reject) => execFile("bash", ["-c", script], (error, stdout) => (error === null ? resolve(stdout) : reject(error))));
  };

  it("定義が置かれていれば、問いの順・掘り下げの終わり方・考えた過程を書かない・秘密を書かない決まりを伝える", async () => {
    const text = await guide(true);
    expect(text).toContain("onboarding start");
    expect(text).toContain("finish <ファイル> none");
    expect(text).toContain("考えた過程は書かない");
    expect(text).toContain("秘密の形の文字で断ったら");
    expect(text).toContain("答えていない問いから続ける");
  });

  it("作り始めるときに確定を待つのは、プロジェクトを作る案だけで、リポジトリ・Issue・セッションは AI が直に作ると伝える（#2429）", async () => {
    const lines = (await guide(true)).split("\n");
    const start = lines.findIndex((line) => line.includes("オンボーディングである"));
    const onboarding = lines.slice(start);
    const waiting = onboarding.filter((line) => line.includes("確定"));
    expect(waiting).toEqual([expect.stringContaining("project_create")]);
    for (const direct of ["gh repo create", "gh issue create", "session_containers/create"]) expect(onboarding.filter((line) => line.includes(direct) && line.includes("直に作って"))).toHaveLength(1);
  });

  it("Issue を作るときは本人を担当者に付け、利用者がほかの担当者を挙げたら従うことを、選べる書き方でなく決まりとして伝える（#2680）", async () => {
    const rules = (await guide(false)).split("\n").filter((line) => line.includes("担当者"));
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatch(/Issue を作るときは、本人を担当者に付ける.*--assignee @me/);
    expect(rules[0]).toMatch(/利用者がほかの担当者を挙げたら、それに従う/);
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
