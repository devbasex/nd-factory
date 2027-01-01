import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CurrentSettings } from "@nd-factory/contracts/machine-endpoint";
import { createCollectorContext } from "../src/collect.ts";
import { type CommandRunner, createCommandRunner } from "../src/command.ts";
import { ndSettingsCommand } from "../src/setting-plans.ts";
import { addContainerSession, fakeDocker, makeContainer } from "./fixtures/collector.ts";
import { addFakeProcess } from "./fixtures/fake-proc.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";
import { jsonlLine } from "./fixtures/sessions.ts";
import { fakeIo } from "./support.ts";

// コンテナの中の `nd-settings` が共有の場所へ書いた依頼を、nd ランタイムがサーバーへ送り、結果をコマンドが出すまで（docs/nd-factory/detail/api.md の「設定の案」）。
// コンテナの中の `sh` は、共有の場所を一時のディレクトリに読み替えて、本物を動かす

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const PLAN = "spl_01890a5d-ac96-774b-bcce-000000000002";
// 作り物の秘密の形の値と、案の中の名前。どちらもログに出ないことを見る
const SECRET = "ghp_" + "Z".repeat(36);
const NAME = "acme-sales";
const TEAM = "team_01890a5d-ac96-774b-bcce-000000000006";

let h: Harness;
let home: string;
let relayRoot: string;
beforeEach(async () => {
  h = await createHarness();
  home = join(h.root, "session-home");
  relayRoot = join(h.root, "session-relay");
  await mkdir(join(home, ".config", "nd-relay"), { recursive: true });
  await writeFile(join(home, ".config", "nd-relay", "container-id"), SES);
  await mkdir(join(relayRoot, SES), { recursive: true });
});
afterEach(async () => {
  await h.cleanup();
});

const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
const shell = createCommandRunner("sh");
/** セッションが 1 つ動いている */
const docker: CommandRunner = async (args, opts) => {
  if (args[0] === "version") return ok("29.0.0");
  if (args[0] === "ps") return ok(args.some((arg) => arg.includes("consult-branch")) ? "" : `${SES} running`);
  const at = args.indexOf("sh");
  if (args[0] === "exec" && at > 0 && args.some((arg) => arg.startsWith("/nd-relay/"))) return await shell(args.slice(at + 1).map((arg) => arg.replace(/^\/nd-relay(?=\/)/, relayRoot)), opts);
  return { code: 1, stdout: "", stderr: "" };
};

/** コマンドを打ち、終わるまで nd ランタイムを進める */
async function command(...args: string[]) {
  const inside = fakeIo({ home });
  let code: number | null = null;
  void ndSettingsCommand(args, inside.io, { relayRoot, pollMs: 5, waitMs: 60_000 }).then((result) => (code = result));
  await h.runUntil(() => code !== null, 2_000);
  return { code, out: inside.out.join("\n"), err: inside.err.join("\n") };
}
const planFile = async (...changes: object[]): Promise<string> => {
  const path = join(home, "plan.json");
  await writeFile(path, JSON.stringify({ changes }));
  return path;
};

describe("runCommand: 設定の案", () => {
  it("案を、出したセッションの ID を付けてサーバーへ送り、受けたことと断られた理由をコマンドが出す。案の中身はログに出ない", async () => {
    const { server, io } = h;
    h.start({ sessionDocker: docker });

    server.settingPlanResult = () => ({ result: "planned", plan_id: PLAN });
    const changes = [
      { kind: "project_create", team_id: TEAM, name: NAME, primary_repository: "acme/docs" },
      { kind: "team_delete", team_id: TEAM },
    ];
    expect(await command("plan", "--file", await planFile(...changes))).toMatchObject({ code: 0, out: expect.stringContaining("確定するまで何も変わりません") });
    expect(server.settingPlans.at(-1)).toEqual({ session_id: SES, changes });

    server.settingPlanResult = () => ({ result: "refused", reason: "role_insufficient", index: 1 });
    expect(await command("plan", "--file", await planFile(...changes))).toMatchObject({ code: 1, err: expect.stringMatching(/changes\[1\]: .*持ち主/) });

    // ミッションのセッションでなければ、サーバーの理由がそのまま届く
    server.settingPlanResult = () => ({ result: "refused", reason: "not_mission", index: null });
    const refused = await command("show");
    expect(refused).toMatchObject({ code: 1, out: "", err: expect.stringContaining("ミッションのセッションだけで使えます") });
    expect(server.settingPlans.at(-1)).toEqual({ session_id: SES, changes: [] });
    expect(server.settingPlans).toHaveLength(3);

    // 共有の場所に依頼も結果も残さない
    expect(await readdir(join(relayRoot, SES, "setting-plans"))).toEqual([]);
    // 同じ種類のログは間引かれるので、残るのは初めの案の行
    const logs = JSON.stringify([io.err, io.out]);
    expect(logs).toContain("settings_planned");
    expect(logs).toContain("project_create");
    expect(logs).not.toContain(NAME);
    expect(server.paths.filter((path) => path.includes("setting_plans"))).toEqual(Array(3).fill("/v1/machine/setting_plans/create"));
  });

  // 前の版の API が返す形。足した値（ndf-home の有無など）を持たない
  const MACHINE = "mch_01890a5d-ac96-774b-bcce-000000000005";
  const PROJECT = "prj_01890a5d-ac96-774b-bcce-000000000007";
  const before: CurrentSettings = {
    session: { machine_id: MACHINE, conversation_id: "organizer-1" },
    account: { display_name: "acme-dev", locale: "ja", conversation_language: "ja", time_zone: "UTC", color_theme: "standard" },
    teams: [{ team_id: TEAM, name: "acme", my_role: "owner" }],
    projects: [{ project_id: PROJECT, team_id: TEAM, name: "acme-web" }],
    machines: [{ machine_id: MACHINE, name: "acme-pc", enabled_team_ids: [TEAM], container: null, machine: null }],
    plans: [],
  };
  const now: CurrentSettings = {
    ...before,
    ndf_home: true,
    has_notification_target: false,
    projects: [{ ...before.projects[0]!, repositories: [{ github_repo: "acme/web", primary: true }], shared_documents: null, sessions: [{ session_id: SES, machine_id: MACHINE, name: null }] }],
    machines: [{ ...before.machines[0]!, ndf_auths: [{ kind: "github", name: null, state: "ready" }] }],
    secrets: [{ holder: "project", project_id: PROJECT, name: "ACME_API_TOKEN", kind: "env", delivery: "ask", has_value: true }],
  };
  it.each([["前の版の", before], ["今の", now]])("%s API の今の設定を、show がそのまま出し、add-pc も動く。要求は前の版の API も受ける形のまま", async (_version, settings) => {
    h.server.settingPlanResult = () => ({ result: "settings", settings });
    h.start({ sessionDocker: docker });
    const shown = await command("show");
    expect([shown.code, JSON.parse(shown.out)]).toEqual([0, settings]);
    expect(await command("add-pc", "--os", "linux")).toMatchObject({ code: 0, out: expect.stringContaining("/me/machines/new?os=linux") });
    // 前の版の API は、知らない項目のある要求を 400 で断る
    expect(h.server.settingPlans).toEqual(Array(2).fill({ session_id: SES, changes: [] }));
  });

  it("サーバーが要求を拒めば、送れなかったことを出し、同じ依頼を送り直さない", async () => {
    h.server.fixed.set("setting_plans/create", { status: 400, body: { type: "about:blank", status: 400, reason: "invalid" } });
    h.start({ sessionDocker: docker });
    expect(await command("show")).toMatchObject({ code: 1, err: expect.stringContaining("400") });
    await h.runFor(120_000, 10_000);
    expect(h.server.paths.filter((path) => path.endsWith("/setting_plans/create"))).toHaveLength(1);
  });

  it("秘密の形の値を書いた案も、断らずにサーバーへ送る。値はログにも結果にも出ない（#2823）", async () => {
    const { server, io } = h;
    server.settingPlanResult = () => ({ result: "planned", plan_id: PLAN });
    h.start({ sessionDocker: docker });
    const changes = [{ kind: "project_create", team_id: TEAM, name: SECRET, primary_repository: "acme/docs" }];
    const planned = await command("plan", "--file", await planFile(...changes));
    expect(planned.code).toBe(0);
    expect(server.settingPlans).toEqual([{ session_id: SES, changes }]);
    await h.runFor(10_000);
    expect(JSON.stringify([io.err, io.out])).toContain("settings_planned");
    expect(JSON.stringify([planned, io.err, io.out, server.heartbeats])).not.toContain(SECRET);
  });

  /** オーガナイザーとバトラーの会話があり、claude の番号 pid の下で `nd-settings` を打つ。開いているファイルは、コマンドを動かすこのプロセスのものを読む */
  async function startUnder(pid: number, isOn: boolean | null, readsRole = true) {
    const { dir } = await makeContainer(relayRoot, SES, { dockerId: "d9" });
    const place = { id: SES, dir, projects: join(dir, "projects") };
    await addContainerSession(place, "w-org", { content: jsonlLine(1), process: { pid: 4100, started: "1" } });
    await addContainerSession(place, "w-butler", { role: "butler", content: jsonlLine(1), process: { pid: 4200, started: "2" } });
    const proc = join(h.root, "proc");
    for (const [one, started] of [[4100, "1"], [4200, "2"], [4300, "3"]] as const) await addFakeProcess(proc, { pid: one, parent: 1, args: ["claude"], started });
    await addFakeProcess(proc, { pid: 4900, parent: pid, args: ["node", "nd-runtime.mjs"] }, { dir: `/proc/${process.pid}/fd` });
    h.server.featureFlags = isOn === null ? [] : [{ name: "session_settings", on: isOn }];
    const sessionDocker: CommandRunner = async (args, opts) => {
      if (!args.includes("/proc")) return await docker(args, opts);
      return readsRole ? await docker(args.map((arg) => (arg === "/proc" ? proc : arg)), opts) : { code: 1, stdout: "", stderr: "" };
    };
    h.start({ collector: createCollectorContext(fakeDocker(relayRoot, { ps: ["d9 running"] }).run, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker });
    await h.runUntil(() => h.server.heartbeats.some((beat) => JSON.stringify(beat).includes("w-butler")), 2_000);
  }

  it.each([
    ["オーガナイザー", 4100, "organizer"],
    ["バトラー", 4200, "butler"],
    ["一覧に無い会話", 4300, "other"],
  ])("トグルが On なら、%s から出した依頼の役を要求に載せ、どの役でも show で読める", async (_name, pid, role) => {
    h.server.settingPlanResult = () => ({ result: "settings", settings: now });
    await startUnder(pid, true);
    const shown = await command("show");
    expect([shown.code, JSON.parse(shown.out)]).toEqual([0, now]);
    expect(h.server.settingPlans).toEqual([{ session_id: SES, changes: [], role }]);
  });

  it.each([["Off", false], ["前の版の API で、知らされていない", null]])("トグルが %s なら、役を載せない", async (_name, isOn) => {
    h.server.settingPlanResult = () => ({ result: "settings", settings: now });
    await startUnder(4100, isOn);
    expect((await command("show")).code).toBe(0);
    expect(h.server.settingPlans).toEqual([{ session_id: SES, changes: [] }]);
  });

  it("役を読めなくても、other として依頼を届ける", async () => {
    h.server.settingPlanResult = () => ({ result: "settings", settings: now });
    await startUnder(4100, true, false);
    expect((await command("show")).code).toBe(0);
    expect(h.server.settingPlans).toEqual([{ session_id: SES, changes: [], role: "other" }]);
  });

  it("依頼のファイルに役を書いても、要求に載らない", async () => {
    await startUnder(4300, true);
    const id = "01890a5d-ac96-474b-8bce-0000000000b1";
    await mkdir(join(relayRoot, SES, "setting-plans"), { recursive: true });
    await writeFile(join(relayRoot, SES, "setting-plans", `${id}.request`), JSON.stringify({ request_id: id, changes: [], role: "organizer" }));
    await h.runFor(20_000, 2_000);
    expect(h.server.settingPlans.filter(({ role }) => role === "organizer")).toEqual([]);
  });
});
