import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CurrentSettings, ProjectSettings } from "@nd-factory/contracts/machine-endpoint";
import { createCollectorContext } from "../src/collect.ts";
import { type CommandRunner, createCommandRunner } from "../src/command.ts";
import { ndSettingsCommand } from "../src/setting-plans.ts";
import { addContainerSession, fakeDocker, makeContainer } from "./fixtures/collector.ts";
import { addFakeProcess } from "./fixtures/fake-proc.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";
import { jsonlLine } from "./fixtures/sessions.ts";
import { fakeIo } from "./support.ts";

// コンテナの中の `nd-settings` が共有の場所へ書いた依頼を、nd ランタイムがサーバーへ送り、結果をコマンドが出すまで（docs/nd-factory/detail/setting-plans.md の「設定の案」）。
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
// コンテナのメモリの上の置き場（/run/nd-secrets）の代わり
let secrets: string;
beforeEach(async () => {
  h = await createHarness();
  home = join(h.root, "session-home");
  relayRoot = join(h.root, "session-relay");
  secrets = join(h.root, "nd-secrets");
  await mkdir(secrets);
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
  if (args[0] === "exec" && at > 0 && args.some((arg) => /^\/(nd-relay|run\/nd-secrets)\//.test(arg))) return await shell(args.slice(at + 1).map((arg) => arg.replace(/^\/nd-relay(?=\/)/, relayRoot).replace(/^\/run\/nd-secrets(?=\/)/, secrets)), opts);
  return { code: 1, stdout: "", stderr: "" };
};

/** コマンドを打ち、終わるまで nd ランタイムを進める */
async function command(...args: string[]) {
  const inside = fakeIo({ home });
  let code: number | null = null;
  void ndSettingsCommand(args, inside.io, { relayRoot, heldDir: join(secrets, "held"), pollMs: 5, waitMs: 60_000 }).then((result) => (code = result));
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
    await addContainerSession(place, "w-conductor", { role: "conductor", content: jsonlLine(1), process: { pid: 4400, started: "4" } });
    await addContainerSession(place, "w-butler", { role: "butler", content: jsonlLine(1), process: { pid: 4200, started: "2" } });
    const proc = join(h.root, "proc");
    for (const [one, started] of [[4100, "1"], [4200, "2"], [4300, "3"], [4400, "4"]] as const) await addFakeProcess(proc, { pid: one, parent: 1, args: ["claude"], started });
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

  // ---- 値を預ける（#4071） ----

  const HELD_VALUE = "example-held-signing-key-0001";
  const ORDER = { transfer_id: "stf_01890a5d-ac96-774b-bcce-0000000000c1", session_id: SES };
  const OWN: ProjectSettings = {
    session: { machine_id: MACHINE, conversation_id: "organizer-1" },
    project: { project_id: PROJECT, name: "acme-web", team: { team_id: TEAM, name: "acme", my_role: "owner" }, repositories: [], shared_documents: null, cloud_federation: { aws: false, gcp: false } },
    secrets: [],
    plans: [],
  };
  const heldEntry = (held: { readonly held: string; readonly held_bytes: number }) => ({ kind: "secret_entry", place: { holder: "project", project_id: PROJECT }, name: "ACME_SIGNING_KEY", secret_kind: "env", delivery: "ask", description: "署名に使う", ...held });
  const heldFiles = async (): Promise<string[]> => await readdir(join(secrets, "held")).catch(() => []);
  /** 値を出し、動いた印を残すコマンド。値は引数に書かず、ファイルから出す */
  const holdArgs = async (): Promise<string[]> => {
    await writeFile(join(h.root, "source"), `${HELD_VALUE}\n`);
    return ["hold", "--name", "ACME_SIGNING_KEY", "--", "sh", "-c", `touch "${join(h.root, "ran")}"; cat "${join(h.root, "source")}"`];
  };
  const hasRun = async (): Promise<boolean> => (await readdir(h.root)).includes("ran");
  /** オーガナイザーが値を預けた所まで進める */
  async function held() {
    h.server.settingPlanResult = ({ changes }) => (changes.length === 0 ? { result: "project_settings", settings: OWN } : { result: "planned", plan_id: PLAN });
    await startUnder(4100, true);
    const done = await command(...(await holdArgs()));
    expect(done).toMatchObject({ code: 0, err: "" });
    return { done, item: JSON.parse(done.out) as { held: string; held_bytes: number } };
  }

  it("預けた値は、確定するまで PC から送られず、確定すると同じ値が送られ、登録できると消える。値は出力・ログ・ほかの要求に出ない", async () => {
    const { server, io } = h;
    const { done, item } = await held();
    expect(item).toEqual({ held: expect.stringMatching(/^hld_/), held_bytes: HELD_VALUE.length });
    const planned = await command("plan", "--file", await planFile(heldEntry(item)));
    expect(planned).toMatchObject({ code: 0, out: expect.stringContaining("確定するよう") });
    expect(server.settingPlans.at(-1)).toEqual({ session_id: SES, changes: [heldEntry(item)], role: "organizer" });
    await h.runFor(60_000, 5_000);
    expect([server.secretDeliveries, await heldFiles()]).toEqual([[], [item.held]]);

    server.heldTransfers = [{ ...ORDER, held: item.held }];
    await h.runUntil(() => server.secretDeliveries.length > 0);
    await h.runFor(10_000, 1_000);
    expect(server.secretDeliveries).toEqual([{ transfer_id: ORDER.transfer_id, values: [{ index: 0, value: HELD_VALUE }] }]);
    expect(await heldFiles()).toEqual([]);
    expect(JSON.stringify([done, planned, server.settingPlans, server.heartbeats, io.err, io.out])).not.toContain(HELD_VALUE);
  });

  it("登録できなければ値は残り、案を出し直して、もう一度送れる", async () => {
    const { server } = h;
    const { item } = await held();
    server.heldDelivered = { result: "recorded", entries: [{ status: "refused", reason: "name_taken", secret_id: null }] };
    server.heldTransfers = [{ ...ORDER, held: item.held }];
    await h.runUntil(() => server.secretDeliveries.length > 0);
    await h.runFor(10_000, 1_000);
    expect(await heldFiles()).toEqual([item.held]);
    expect((await command("plan", "--file", await planFile(heldEntry(item)))).code).toBe(0);

    // 初めの応答が届かずに送り直しても、登録できていたと分かれば消す
    server.heldDelivered = { result: "closed", entries: [{ status: "registered", reason: null, secret_id: null }] };
    server.heldTransfers = [{ ...ORDER, transfer_id: "stf_01890a5d-ac96-774b-bcce-0000000000c2", held: item.held }];
    await h.runUntil(() => server.secretDeliveries.length > 1);
    await h.runFor(10_000, 1_000);
    expect(server.secretDeliveries.at(-1)?.values).toEqual([{ index: 0, value: HELD_VALUE }]);
    expect(await heldFiles()).toEqual([]);
  });

  it("預けた値が無くなっていれば、確定の後は held_value_missing を送り、案は出さずに hold で作り直すよう案内する", async () => {
    const { server } = h;
    const { item } = await held();
    await rm(join(secrets, "held", item.held));
    const asked = server.settingPlans.length;
    expect(await command("plan", "--file", await planFile(heldEntry(item)))).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/changes\[0\]: .*nd-settings hold で値を作り直して預け.*出し直して/) });
    expect(server.settingPlans).toHaveLength(asked);
    server.heldTransfers = [{ ...ORDER, held: item.held }];
    await h.runUntil(() => server.secretDeliveries.length > 0);
    expect(server.secretDeliveries[0]?.values).toEqual([{ index: 0, problem: "held_value_missing" }]);
  });

  it("バトラーの会話からも預けられる", async () => {
    h.server.settingPlanResult = () => ({ result: "project_settings", settings: OWN });
    await startUnder(4200, true);
    expect((await command(...(await holdArgs()))).code).toBe(0);
    expect(await heldFiles()).toHaveLength(1);
  });

  const mission = { result: "settings", settings: now } as const;
  const own = { result: "project_settings", settings: OWN } as const;
  const off = { result: "refused", reason: "not_mission", index: null } as const;
  it.each([
    ["一覧にある、ほかの役の会話", 4400, true, own, /ndf ask の質問.*オーガナイザー/],
    ["一覧に無い会話（ワーカーとレフェリー）", 4300, true, own, /ndf ask の質問.*オーガナイザー/],
    ["ミッションのセッション", 4100, true, mission, /開発のセッションだけ.*secrets\/create/],
    ["トグルが Off の間", 4100, false, off, /まだ使えません.*フロントの「設定」/],
  ])("%sの hold は、コマンドを動かさず、値を預けずに、理由と次にすることを返す", async (_name, pid, isOn, outcome, text) => {
    h.server.settingPlanResult = () => outcome;
    await startUnder(pid, isOn);
    expect(await command(...(await holdArgs()))).toMatchObject({ code: 1, out: "", err: expect.stringMatching(text) });
    expect([await hasRun(), await heldFiles()]).toEqual([false, []]);
  });
});
