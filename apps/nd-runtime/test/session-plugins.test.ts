import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile, rename, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import type { SessionPlugin } from "@nd-factory/contracts/machine-endpoint";
import { PLUGINS_MAX } from "@nd-factory/contracts/plugins";
import { PLACED_SESSIONS_MAX } from "@nd-factory/contracts/rows/audit";
import { SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import { type CommandResult, type CommandRunner, createCommandRunner } from "../src/command.ts";
import { fakeDocker, NAMES, seedSessions, SES } from "./fixtures/fake-docker.ts";
import { createPluginRepository, type Files, linkTo } from "./fixtures/plugin-repository.ts";
import type { Harness } from "./fixtures/run-harness.ts";
import { instruction, manager, process as settle, TEAM } from "./fixtures/session-containers.ts";
import { root, useSessionRoot } from "./fixtures/session-root.ts";
import { SCRIPT_TIMEOUT } from "./fixtures/session-script.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";
import { MACHINE_ID } from "./support.ts";

// 本人が入れたプラグインと Skill の配置（docs/nd-factory/plugins.md の「1 つを置くまで」）。コンテナの中の手順は、手元の session.sh を本物の Git で動かす

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const RUNNING = [{ session_id: SES, state: "running" as const }];
const DAY = 24 * 60 * 60_000;
const manifest = (name: string) => JSON.stringify({ name, version: "1.0.0" });
const MANIFEST_PATH = ".claude-plugin/plugin.json";
const DEMO: Files = { "demo/.claude-plugin/plugin.json": manifest("demo"), "demo/skills/hello/SKILL.md": "hello" };

let h: Harness | undefined;
useSessionRoot();
let commit: (files: Files) => string;
let now: number;
beforeEach(() => {
  commit = createPluginRepository(join(root, "git"), "acme/skills");
  now = Date.now();
});
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  // 置いたフォルダは書けなくしてあるので、片付けられるように戻す
  execFileSync("chmod", ["-R", "u+w", root]);
});

/** プラグインの手順だけを手元の session.sh で動かす偽の Docker。`meddle` は、手順の結果を替える */
function dockerWithPlugins(meddle: (step: string, result: CommandResult) => CommandResult = (_, result) => result) {
  const docker = fakeDocker();
  const steps: string[] = [];
  const bash = createCommandRunner("bash", {
    PATH: env["PATH"], HOME: root, ND_PLUGINS: join(root, "opt/plugins"), ND_PLUGIN_MARKS: join(root, "marks"), ND_PLUGIN_SETTINGS: join(root, "claude", "50-nd-plugins.json"),
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.file://${root}/git/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/",
  });
  const runner: CommandRunner = async (args, opts) => {
    const [step = "", ...rest] = args.slice(args.indexOf("/opt/nd-session/session.sh") + 1);
    if (!step.startsWith("plugin")) return await docker.runner(args, opts);
    steps.push(step);
    return meddle(step, await bash([SCRIPT, step, ...rest], opts));
  };
  return { docker: { ...docker, runner }, steps };
}
const plugin = (commit_sha: string, over: Partial<SessionPlugin> = {}): SessionPlugin => ({ name: "demo", repository: "acme/skills", path: "demo", commit_sha, ...over });

function setup({ on = true, meddle }: { on?: boolean; meddle?: Parameters<typeof dockerWithPlugins>[0] } = {}) {
  const { docker, steps } = dockerWithPlugins(meddle);
  const problems: string[] = [];
  const flags = { on };
  const m = manager(docker, { usesPlugins: () => flags.on, onProblem: (reason: string) => problems.push(reason), now: () => now });
  /** 一覧を渡し、裏の配置が終わるまで待つ */
  const place = (plugins: SessionPlugin[] | undefined) => m.placeSessionPlugins(plugins === undefined ? undefined : [{ session_id: SES, plugins }], RUNNING);
  const reported = () => m.placedPlugins().flatMap(({ plugins }) => plugins.map(({ name }) => name));
  return { m, docker, steps, problems, flags, place, reported };
}
const folders = async (): Promise<string[]> => (existsSync(join(root, "opt/plugins")) ? await readdir(join(root, "opt/plugins")) : []);
/** 置いたフォルダの名前は <プラグインの名前>@<ハッシュ> */
const placed = async (): Promise<string[]> => (await folders()).map((folder) => folder.split("@")[0] ?? "");
const inPlugin = async (name: string, path = ""): Promise<string> => join(root, "opt/plugins", (await folders()).find((folder) => folder.startsWith(`${name}@`)) ?? name, path);

describe("プラグインの配置（#2969）", SCRIPT_TIMEOUT, () => {
  it("選んだ SHA の中身だけを、書けないフォルダに置き、名前と SHA を報告する。サーバーが受けるまで、同じ報告を出す", async () => {
    const sha = commit(DEMO);
    commit({ "demo/.claude-plugin/plugin.json": manifest("demo"), "demo/skills/hello/SKILL.md": "後のコミット" });
    const { m, place, reported } = setup();
    await place([plugin(sha)]);
    expect(reported()).toEqual(["demo"]);
    expect(await readFile(await inPlugin("demo", "skills/hello/SKILL.md"), "utf8")).toBe("hello");
    for (const path of ["", "skills/hello", "skills/hello/SKILL.md"]) expect((await lstat(await inPlugin("demo", path))).mode & 0o222, path).toBe(0);
    const report = m.placedPlugins();
    expect(report).toEqual([{ session_id: SES, plugins: [{ name: "demo", commit_sha: sha }] }]);
    m.placedPluginsSent(report);
    expect(m.placedPlugins()).toEqual([]);
  });

  it("リポジトリに新しいコミットができても、渡される SHA が変わるまで、置いた中身は変わらない。変わると替える", async () => {
    const sha = commit(DEMO);
    const { place, reported } = setup();
    const skill = async () => await readFile(await inPlugin("demo", "skills/hello/SKILL.md"), "utf8");
    await place([plugin(sha)]);
    const next = commit({ "demo/.claude-plugin/plugin.json": manifest("demo"), "demo/skills/hello/SKILL.md": "新しい中身" });
    now += 24 * 60 * 60_000;
    await place([plugin(sha)]);
    expect(await skill()).toBe("hello");
    await place([plugin(next)]);
    expect(await skill()).toBe("新しい中身");
    expect(reported()).toEqual(["demo"]);
  });

  it("中身を替えると、フォルダの名前も変わる。動いている Claude Code が見張るのは、フォルダの一覧だけのため", async () => {
    const sha = commit(DEMO);
    const next = commit({ ...DEMO, "demo/skills/hello/SKILL.md": "新しい中身" });
    const { place } = setup();
    const seen: string[][] = [];
    for (const one of [sha, next, sha]) {
      await place([plugin(one)]);
      seen.push(await folders());
    }
    expect(seen.map((names) => names.length)).toEqual([1, 1, 1]);
    expect(seen[1]).not.toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
  });

  it("名前だけのフォルダに置く前の版が置いたものは、中身が同じ間は残し、変わると替える", async () => {
    const sha = commit(DEMO);
    await setup().place([plugin(sha)]);
    await rename(await inPlugin("demo"), join(root, "opt/plugins/demo"));
    const { place, reported } = setup();
    await place([plugin(sha)]);
    expect(await folders()).toEqual(["demo"]);
    expect(reported()).toEqual(["demo"]);
    await place([plugin(commit({ ...DEMO, "demo/skills/hello/SKILL.md": "新しい中身" }))]);
    expect(await folders()).toEqual([expect.stringMatching(/^demo@/)]);
    expect(await readFile(await inPlugin("demo", "skills/hello/SKILL.md"), "utf8")).toBe("新しい中身");
  });

  it("単独の Skill は、同じ名前のプラグインに包む", async () => {
    const sha = commit({ "notes/SKILL.md": "書き方", "notes/more/a.md": "材料", "notes/link.md": linkTo("more/a.md") });
    const { place, reported } = setup();
    await place([plugin(sha, { name: "notes", path: "notes" })]);
    expect(reported()).toEqual(["notes"]);
    expect(JSON.parse(await readFile(await inPlugin("notes", ".claude-plugin/plugin.json"), "utf8"))).toEqual({ name: "notes" });
    expect(await readFile(await inPlugin("notes", "skills/notes/link.md"), "utf8")).toBe("材料");
  });

  it(`${MANIFEST_PATH} の無いフォルダは、渡された中身の一覧をそのファイルにして置く。一覧が変われば、同じ SHA でも置き直す`, async () => {
    const sha = commit({ "course/learn/SKILL.md": "学ぶ" });
    const { place, reported } = setup();
    const written = async () => await readFile(await inPlugin("course", MANIFEST_PATH), "utf8");
    for (const skills of [["./learn"], ["./learn", "./more"]]) {
      const manifest = JSON.stringify({ name: "course", skills });
      await place([plugin(sha, { name: "course", path: "course", manifest })]);
      expect(reported()).toEqual(["course"]);
      expect(await written()).toBe(manifest);
    }
    expect(await readFile(await inPlugin("course", "learn/SKILL.md"), "utf8")).toBe("学ぶ");
    expect((await lstat(await inPlugin("course", ".claude-plugin/plugin.json"))).mode & 0o222).toBe(0);
  });

  it(`フォルダに ${MANIFEST_PATH} があれば、一覧を渡されても書き換えない。一覧の名前が選んだ名前と違えば置かない`, async () => {
    const sha = commit({ ...DEMO, "course/learn/SKILL.md": "学ぶ" });
    const { place, reported, problems } = setup();
    await place([plugin(sha, { manifest: JSON.stringify({ name: "demo", skills: ["./x"] }) }), plugin(sha, { name: "course", path: "course", manifest: JSON.stringify({ name: "ndf" }) })]);
    expect(reported()).toEqual(["demo"]);
    expect(await readFile(await inPlugin("demo", ".claude-plugin/plugin.json"), "utf8")).toBe(manifest("demo"));
    expect(problems).toEqual(["session_plugin_refused"]);
  });

  it("コンテナの手順が、中身の一覧を知らない前の版なら、手順が替わった後に試し直して置く", async () => {
    const sha = commit({ "course/learn/SKILL.md": "学ぶ" });
    let isOld = true;
    const { place, reported, m } = setup({ meddle: (step, result) => (isOld && step === "plugin-place-listed" ? { code: 2, stdout: "", stderr: "" } : result) });
    const course = plugin(sha, { name: "course", path: "course", manifest: JSON.stringify({ name: "course", skills: ["./learn"] }) });
    await place([course]);
    expect(m.unplacedPlugins()).toMatchObject([{ name: "course", reason: "not_placed" }]);
    isOld = false;
    now += 10 * 60_000;
    await place([course]);
    expect(reported()).toEqual(["course"]);
  });

  it.each([
    ["plugin.json の名前が ndf", { "demo/.claude-plugin/plugin.json": manifest("ndf") }],
    ["plugin.json の名前が決まった形でない", { "demo/.claude-plugin/plugin.json": manifest("../Demo") }],
    ["plugin.json が JSON でない", { "demo/.claude-plugin/plugin.json": "{" }],
    ["絶対パスのリンク", { ...DEMO, "demo/link": linkTo("/etc/passwd") }],
    ["親をたどって外へ出るリンク", { ...DEMO, "demo/skills/link": linkTo("../../other") }],
    ["外へ出るフォルダへのリンク", { ...DEMO, "demo/up": linkTo("..") }],
    ["plugin.json も SKILL.md も無い", { "demo/README.md": "x" }],
  ] satisfies [string, Files][])("決まりに合わない中身は置かず、ほかのものは置く: %s", async (_name, files) => {
    const sha = commit({ ...files, "good/SKILL.md": "good" });
    const { place, reported, problems, steps } = setup();
    await place([plugin(sha), plugin(sha, { name: "good", path: "good" })]);
    expect(reported()).toEqual(["good"]);
    expect(await placed()).toEqual(["good"]);
    expect(problems).toEqual(["session_plugin_refused"]);
    // SHA が同じなら中身は変わらないので、時間がたっても取り直さない
    now += DAY;
    await place([plugin(sha), plugin(sha, { name: "good", path: "good" })]);
    expect(steps.filter((step) => step === "plugin-fetch")).toHaveLength(2);
  });

  it.each(["ndf", "nd-factory"])("渡さない名前 %s は、一覧にあっても取得も配置もしない", async (name) => {
    const sha = commit({ "demo/.claude-plugin/plugin.json": manifest(name), "good/SKILL.md": "good" });
    const { place, reported, steps } = setup();
    await place([plugin(sha, { name }), plugin(sha, { name: "good", path: "good" })]);
    expect(reported()).toEqual(["good"]);
    expect(await placed()).toEqual(["good"]);
    expect(steps.filter((step) => step === "plugin-fetch")).toHaveLength(1);
  });

  it("取得したものが、選んだ SHA のコミットを持たなければ置かない", async () => {
    const other = commit({ "demo/.claude-plugin/plugin.json": manifest("demo"), "demo/skills/hello/SKILL.md": "すり替え" });
    const sha = commit(DEMO);
    const packs = new Map<string, string>();
    const { place, problems, m } = setup({ meddle: (step, result) => (step === "plugin-fetch" ? { ...result, stdout: packs.get("other") ?? (packs.set("other", result.stdout), result.stdout) } : result) });
    await place([plugin(other)]);
    expect(await placed()).toEqual(["demo"]);
    await place([plugin(sha)]);
    expect(problems).toEqual(["session_plugin_not_placed"]);
    expect(m.placedPlugins()).toEqual([{ session_id: SES, plugins: [] }]);
    expect(await placed()).toEqual([]);
  });

  it("取得できなくても、セッションは始まる。置けなかったものは報告せず、時間を空けて試し直す", async () => {
    const sha = commit(DEMO);
    let isDown = true;
    const { m, place, reported, problems, steps } = setup({ meddle: (step, result) => (isDown && step === "plugin-fetch" ? { code: 1, stdout: "", stderr: "" } : result) });
    await m.placeSessionPlugins([{ session_id: SES, plugins: [plugin(sha)] }], []);
    expect((await settle(m, instruction())).at(-1)).toMatchObject({ kind: "running" });
    // 始めたときの配置は、会話を待たせずに裏で続く。同じ一覧を渡して、その終わりを待つ
    await place([plugin(sha)]);
    expect(problems).toEqual(["session_plugin_not_fetched"]);
    expect(m.placedPlugins()).toEqual([]);
    isDown = false;
    await place([plugin(sha)]);
    expect(steps.filter((step) => step === "plugin-fetch")).toHaveLength(1);
    now += 10 * 60_000;
    await place([plugin(sha)]);
    expect(reported()).toEqual(["demo"]);
  });

  it("置けなかったものの名前・SHA・理由の種類を、置けるまで報告し、置けたら消す", async () => {
    const sha = commit({ ...DEMO, "bad/README.md": "x" });
    let isDown = true;
    const { m, place, reported } = setup({ meddle: (step, result) => (isDown && step === "plugin-fetch" ? { code: 1, stdout: "", stderr: "" } : result) });
    const both = [plugin(sha), plugin(sha, { name: "bad", path: "bad" })];
    const failed = (name: string, reason: string) => ({ name, commit_sha: sha, reason, session_ids: [SES] });
    await place(both);
    expect(m.unplacedPlugins()).toEqual([failed("demo", "not_fetched"), failed("bad", "not_fetched")]);
    isDown = false;
    now += 10 * 60_000;
    await place(both);
    expect(reported()).toEqual(["demo"]);
    expect(m.unplacedPlugins()).toEqual([failed("bad", "refused")]);
    // 使うのをやめたものは、置けなかったものにも数えない
    await place([plugin(sha)]);
    expect(m.unplacedPlugins()).toEqual([]);
  });

  describe("上限で切ったとき（#4027）", () => {
    const idOf = (n: number) => `ses_01890a5d-ac96-774b-bcce-${String(n).padStart(12, "0")}` as typeof SES;
    const SHA = "a".repeat(40);
    const named = (name: string) => plugin(SHA, { name, path: name });
    /** 手順はどれも動かさず、取得を失敗させるか、置けたことにする */
    const many = async (sessions: number, pluginsOf: (n: number) => SessionPlugin[], { fetched = false, remaining, isLastFirst = false }: { fetched?: boolean; remaining?: number; isLastFirst?: boolean } = {}) => {
      const docker = fakeDocker();
      const runner: CommandRunner = async (args, opts) => {
        const step = args[args.indexOf("/opt/nd-session/session.sh") + 1] ?? "";
        if (!step.startsWith("plugin")) return await docker.runner(args, opts);
        if (step === "plugins-keep") return { code: 0, stdout: JSON.stringify({ placed: fetched ? ["demo"] : [], removed: false }), stderr: "" };
        return { code: 1, stdout: "", stderr: "" };
      };
      const m = manager({ ...docker, runner }, { usesPlugins: () => true, now: () => now });
      const ids = Array.from({ length: sessions }, (_, n) => idOf(n + 1));
      seedSessions(docker, sessions);
      const lists = ids.map((session_id, n) => ({ session_id, plugins: pluginsOf(n), ...(remaining === undefined ? {} : { plugins_remaining: remaining }) }));
      const running = ids.map((session_id) => ({ session_id, state: "running" as const }));
      // 最後のセッションの配置を、ほかより先に終わらせる
      if (isLastFirst) await m.placeSessionPlugins(lists, running.slice(-1));
      await m.placeSessionPlugins(lists, running);
      return m;
    };

    it("プラグインを上限で切ったら、載せなかった数をセッションごとに返す。上限までなら返さない", async () => {
      const half = PLUGINS_MAX / 2;
      const namesOf = (count: number) => (n: number) => Array.from({ length: count }, (_, k) => named(`p${n}-${k}`));
      const cut = await many(2, namesOf(half + 1));
      expect(cut.unplacedPlugins()[0]?.reason).toBe("not_fetched");
      expect([cut.unplacedPlugins().length, cut.unplacedPluginsRemaining()]).toEqual([PLUGINS_MAX, [{ session_id: idOf(2), remaining: 2 }]]);
      const full = await many(2, namesOf(half));
      expect([full.unplacedPlugins().length, full.unplacedPluginsRemaining()]).toEqual([PLUGINS_MAX, []]);
    });

    it("配置がどの順に終わっても、受け取った一覧の順に載せ、後ろのセッションの分を残りに数える", async () => {
      const m = await many(2, (n) => Array.from({ length: PLUGINS_MAX / 2 + 1 }, (_, k) => named(`p${n}-${k}`)), { isLastFirst: true });
      expect(m.unplacedPluginsRemaining()).toEqual([{ session_id: idOf(2), remaining: 2 }]);
    });

    it("セッションを上限で切ったら、載せなかったセッションの分を返す", async () => {
      const m = await many(SESSION_CONTAINERS_MAX + 1, () => [named("demo")]);
      expect(m.unplacedPlugins().map(({ session_ids }) => session_ids.length)).toEqual([SESSION_CONTAINERS_MAX]);
      expect(m.unplacedPluginsRemaining()).toEqual([{ session_id: idOf(SESSION_CONTAINERS_MAX + 1), remaining: 1 }]);
    });

    it("サーバーが上限で渡さなかった数を、置けなかった残りの数に足す", async () => {
      const m = await many(1, () => [named("demo")], { remaining: 3 });
      expect([m.unplacedPlugins().length, m.unplacedPluginsRemaining()]).toEqual([1, [{ session_id: idOf(1), remaining: 3 }]]);
    });

    it("置いたプラグインの記録は、1 回の上限を超えた分を失わず、次の回に送る", async () => {
      const m = await many(PLACED_SESSIONS_MAX + 2, () => [named("demo")], { fetched: true });
      const first = m.placedPlugins();
      m.placedPluginsSent(first);
      const second = m.placedPlugins();
      m.placedPluginsSent(second);
      expect([first.length, second.length, m.placedPlugins()]).toEqual([PLACED_SESSIONS_MAX, 2, []]);
      expect(new Set([...first, ...second].map(({ session_id }) => session_id)).size).toBe(PLACED_SESSIONS_MAX + 2);
    });
  });

  it("コンテナの中に置けないときと、置き場を用意できないときは、置けない（not_placed）と報告する", async () => {
    const sha = commit(DEMO);
    for (const broken of ["plugin-place", "plugins-keep"]) {
      const { m, place } = setup({ meddle: (step, result) => (step === broken ? { code: 1, stdout: "", stderr: "" } : result) });
      await place([plugin(sha)]);
      expect(m.unplacedPlugins(), broken).toEqual([{ name: "demo", commit_sha: sha, reason: "not_placed", session_ids: [SES] }]);
    }
  });

  // 現状固定（#3399）
  it.each(["plugins-keep", "plugin-fetch", "plugin-place"])("%s の途中で一時停止したら、失敗に数えず、戻した後に一覧を受けると置く", async (at) => {
    const sha = commit(DEMO);
    const { m, docker, place, reported, problems } = setup({
      meddle: (step, result) => {
        const container = docker.containers.get(NAMES.container)!;
        if (step !== at || container.paused === true || hasPaused) return result;
        hasPaused = true;
        container.paused = true;
        return { code: 1, stdout: "", stderr: "" };
      },
    });
    let hasPaused = true;
    expect((await settle(m, instruction())).at(-1)).toMatchObject({ kind: "running" });
    hasPaused = false;
    await place([plugin(sha)]);
    expect([hasPaused, problems, reported(), m.unplacedPlugins()]).toEqual([true, [], [], []]);
    docker.containers.get(NAMES.container)!.paused = false;
    await place([plugin(sha)]);
    expect([reported(), problems]).toEqual([["demo"], []]);
  });

  it("同じものを 2 つのセッションへ同時に置いても、取得は 1 回だけ行う", async () => {
    const sha = commit(DEMO);
    const { m, steps } = setup();
    const other = SES.replace(/.$/, (last) => (last === "9" ? "8" : "9"));
    await m.placeSessionPlugins([SES, other].map((session_id) => ({ session_id, plugins: [plugin(sha)] })), [SES, other].map((session_id) => ({ session_id, state: "running" as const })));
    expect(steps.filter((step) => step === "plugin-fetch")).toHaveLength(1);
  });

  it("一覧から消えたものと、載らなくなったセッションのものは消す。項目の無い回は、前のものを残す", async () => {
    const sha = commit({ ...DEMO, "good/SKILL.md": "good" });
    const { m, place, reported, steps } = setup();
    await place([plugin(sha), plugin(sha, { name: "good", path: "good" })]);
    expect(reported()).toEqual(["demo", "good"]);
    const before = steps.length;
    await place(undefined);
    await place([plugin(sha), plugin(sha, { name: "good", path: "good" })]);
    expect(steps).toHaveLength(before);
    expect((await placed()).toSorted()).toEqual(["demo", "good"]);
    await place([plugin(sha, { name: "good", path: "good" })]);
    expect(reported()).toEqual(["good"]);
    expect(await placed()).toEqual(["good"]);
    await m.placeSessionPlugins([], RUNNING);
    expect(m.placedPlugins()).toEqual([{ session_id: SES, plugins: [] }]);
    expect(await placed()).toEqual([]);
  });

  it("nd ランタイムを起動し直した後も、一覧を受けるまでは残し、同じものは取得し直さずに報告する", async () => {
    const sha = commit(DEMO);
    const first = setup();
    await first.place([plugin(sha)]);
    expect(first.reported()).toEqual(["demo"]);
    const { m, place, reported, steps } = setup();
    await settle(m, instruction());
    expect(await placed()).toEqual(["demo"]);
    await place([plugin(sha)]);
    expect(reported()).toEqual(["demo"]);
    expect(new Set(steps)).toEqual(new Set(["plugins-keep"]));
  });

  it("フィーチャートグルが Off の間は、一覧を受けても置かず、置き場も管理の設定も残さない。On なら、何も入れていなくても用意する", async () => {
    const sha = commit(DEMO);
    const { m, flags, place, steps } = setup({ on: false });
    await m.placeSessionPlugins([{ session_id: SES, plugins: [plugin(sha)] }], []);
    await settle(m, instruction());
    await place([plugin(sha)]);
    expect(existsSync(join(root, "opt/plugins"))).toBe(false);
    expect(new Set(steps)).toEqual(new Set(["plugins-keep"]));
    flags.on = true;
    await place([]);
    expect(existsSync(join(root, "opt/plugins"))).toBe(true);
    expect(JSON.parse(await readFile(join(root, "claude/50-nd-plugins.json"), "utf8"))).toEqual({ enabledPlugins: { "ndf@ai-plugins": true } });
    flags.on = false;
    await place(undefined);
    expect(existsSync(join(root, "opt/plugins"))).toBe(false);
    expect(existsSync(join(root, "claude/50-nd-plugins.json"))).toBe(false);
    expect(m.placedPlugins()).toEqual([]);
  });

  it("同じ SHA の写しが PC にあれば取得せずに使い、30 日使わなかった写しは消す", async () => {
    const sha = commit(DEMO);
    const { m, place, reported, steps } = setup();
    await place([plugin(sha)]);
    expect(reported()).toEqual(["demo"]);
    await place([]);
    expect(reported()).toEqual([]);
    await place([plugin(sha)]);
    expect(reported()).toEqual(["demo"]);
    expect(steps.filter((step) => step === "plugin-fetch")).toHaveLength(1);
    const old = join(root, "plugins", "old.pack");
    await writeFile(old, "");
    await utimes(old, (now - 31 * DAY) / 1000, (now - 31 * DAY) / 1000);
    now += DAY;
    await m.placeSessionPlugins([{ session_id: SES, plugins: [plugin(sha)] }], RUNNING);
    expect(existsSync(old)).toBe(false);
  });

  it("ハートビートの応答の一覧を置き、置いたものを次の要求の placed_plugins で 1 回だけ報告する", async () => {
    const sha = commit(DEMO);
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server } = h;
    const { docker } = dockerWithPlugins();
    docker.containers.set("nd-relay-collector", { running: true, labels: {}, args: [] });
    server.sessionInstructions = [instruction()];
    server.enabledTeams = [TEAM];
    server.featureFlags = [{ name: "plugins", on: true }];
    server.sessionPlugins = [{ session_id: SES, plugins: [plugin(sha)] }];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    const reports = () => server.heartbeats.flatMap(({ placed_plugins }) => (placed_plugins === undefined ? [] : [placed_plugins]));
    await h.runUntil(() => reports().length > 0);
    await h.runFor(180_000);
    expect(reports()).toEqual([[{ session_id: SES, plugins: [{ name: "demo", commit_sha: sha }] }]]);
    expect(server.invalid).toBe(0);
  });

  it(`応答に、この版が知らない項目を持つプラグインがあっても、応答を断らず、${MANIFEST_PATH} のあるものと単独の Skill を置く`, async () => {
    const sha = commit({ ...DEMO, "notes/SKILL.md": "書き方", "course/learn/SKILL.md": "学ぶ" });
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server } = h;
    const { docker } = dockerWithPlugins();
    docker.containers.set("nd-relay-collector", { running: true, labels: {}, args: [] });
    server.sessionInstructions = [instruction()];
    server.enabledTeams = [TEAM];
    server.featureFlags = [{ name: "plugins", on: true }];
    // 中身の一覧を知らない前の版が、manifest を受けたときと同じ形
    const unknown = { ...plugin(sha, { name: "course", path: "course" }), later_manifest: JSON.stringify({ name: "course" }) };
    server.sessionPlugins = [{ session_id: SES, plugins: [unknown, plugin(sha), plugin(sha, { name: "notes", path: "notes" })] }];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.heartbeats.at(-1)?.unplaced_plugins !== undefined);
    expect((await placed()).toSorted()).toEqual(["demo", "notes"]);
    expect(server.heartbeats.at(-1)?.unplaced_plugins).toMatchObject([{ name: "course", reason: "refused" }]);
  });

  it("取得できなかったものを、ハートビートの unplaced_plugins で毎回報告し、取得できたら載せない", async () => {
    const sha = commit(DEMO);
    let isDown = true;
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server } = h;
    const { docker } = dockerWithPlugins((step, result) => (isDown && step === "plugin-fetch" ? { code: 1, stdout: "", stderr: "" } : result));
    docker.containers.set("nd-relay-collector", { running: true, labels: {}, args: [] });
    server.sessionInstructions = [instruction()];
    server.enabledTeams = [TEAM];
    server.featureFlags = [{ name: "plugins", on: true }];
    server.sessionPlugins = [{ session_id: SES, plugins: [plugin(sha)], plugins_remaining: 2 }];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    const last = () => server.heartbeats.at(-1)?.unplaced_plugins;
    await h.runUntil(() => last() !== undefined);
    const count = server.heartbeats.length;
    await h.runFor(180_000);
    expect(server.heartbeats.length).toBeGreaterThan(count);
    expect(last()).toEqual([{ name: "demo", commit_sha: sha, reason: "not_fetched", session_ids: [SES] }]);
    // サーバーが上限で渡さなかった残りの数も、同じ報告に載せる（#4027）
    expect(server.heartbeats.at(-1)?.unplaced_plugins_remaining).toEqual([{ session_id: SES, remaining: 2 }]);
    expect(server.invalid).toBe(0);
    isDown = false;
    await h.runUntil(() => last() === undefined);
    expect(server.heartbeats.flatMap(({ placed_plugins }) => placed_plugins ?? []).at(-1)).toEqual({ session_id: SES, plugins: [{ name: "demo", commit_sha: sha }] });
  });
});
