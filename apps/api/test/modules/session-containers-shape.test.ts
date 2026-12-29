import { writeRow } from "@nd-factory/contracts/row-codec";
import type { MachineRow, SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { describe, expect, it } from "vitest";
import { sessionInstructions } from "../../src/modules/local/containers.ts";
import { human, INC, MCH, MCH2, OWNER, PRJ, SES, uuid, world } from "./world.ts";

// 現状固定テスト（#3129 のリファクタリング）: セッションの一覧の行と、nd ランタイムへ渡す指示の、欄の値と並びを固定する。
// 期待値は今の実装の出力。仕様のテストは containers.test.ts などの機能ごとのファイルにある。値はどれも作り物

const AT = "2026-12-01T00:00:00.000Z";
const sessionOf = (n: number): SessionContainerRow["session_id"] => `ses_${uuid(n)}` as SessionContainerRow["session_id"];
const secretOf = (n: number) => `sec_${uuid(n)}` as NonNullable<SessionContainerRow["secret_ids"]>[number];
const WAIT = { wait_id: "a".repeat(64), until: "2099-01-01T00:00:00.000Z", answered: null, result: null };
const CONSULTATION = { theme_id: `thm_${uuid(1)}` } as NonNullable<SessionContainerRow["consultation"]>;
const HANDOVER = { project_id: PRJ, repository: "acme/web", private: true, count: 1, texts: { issues: [{ title: "題", body: "本文" }], mvv: null }, state: "waiting", urls: [], problem: null } as unknown as NonNullable<SessionContainerRow["handover"]>;
const CONTINUED = { issue: 12, run_updated_at: AT, state: "starting", problem: null, at: AT } as const;

// どの欄も持つ行。standby_at・pausable・context_extension は動いている間だけ、force は止める途中だけ出る
const FULL: Partial<SessionContainerRow> = {
  branch: "topic",
  name: "acme の開発",
  short_id: 7,
  repository_facts: { ndf: true, branches: ["main"] },
  consultation: CONSULTATION,
  push: { commit: "b".repeat(40), state: "pushed", problem: null },
  handover: HANDOVER,
  continued_run: CONTINUED,
  continue_from: { session_id: sessionOf(90), name: "handoff" } as NonNullable<SessionContainerRow["continue_from"]>,
  dismissed_runs: [{ issue: 3, until: AT }],
  dismissed_items: [{ repo: "web", name: "#4", reason: null }],
  queue_order: { order_id: uuid(5), repo: "web", github: "acme/web", names: ["#1"], state: "applied", problem: null, at: AT } as NonNullable<SessionContainerRow["queue_order"]>,
  queue_adds: [{ add_id: uuid(6), github: "acme/web", tracker: "github", number: 8, how: { kind: "run_once" }, github_user_ids: ["1001"], state: "pending", problem: null, at: AT }] as unknown as NonNullable<SessionContainerRow["queue_adds"]>,
  resumed_at: AT,
  restart_at: AT,
  standby_at: AT,
  paused_at: AT,
  force: true,
  secret_ids: [secretOf(1)],
  clouds: ["aws"],
  live_secrets: true,
  project_image: { code: "build_failed", text: "" } as NonNullable<SessionContainerRow["project_image"]>,
  docker_problem: "起こせない",
  context_extension: WAIT,
  stop_left: { unpushed: [], runs: [1] },
  stopped_local_env: "acme-env" as NonNullable<SessionContainerRow["stopped_local_env"]>,
  moving_to: MCH2,
  moved_to: MCH2,
  moved_from: MCH2,
  carry_settled: false,
};

const setup = () => {
  const w = world({});
  w.machine(MCH, OWNER, { containers: "ready", runtime_features: ["pause"] });
  const turnOn = (name: "session_pause" | "context_extension" | "local_environment" | "session_move") => w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name, on: true, updated_at: AT }));
  const listed = async () => (await w.read(human(OWNER), "session_containers.list", {})).items as Record<string, unknown>[];
  return { ...w, turnOn, listed };
};
const shapeOf = (rows: readonly object[]): string => rows.map((row) => JSON.stringify(row)).join("\n");

describe("セッションの一覧の行（現状固定）", () => {
  it("必ず持つ欄だけの行は、無い欄を null か空にするか、欄ごと出さない", async () => {
    const at = setup();
    at.session();
    expect(shapeOf(await at.listed())).toMatchInlineSnapshot(`"{"machine_id":"mch_01890a5d-ac96-774b-bcce-000000000001","session_id":"ses_01890a5d-ac96-774b-bcce-000000000051","project_id":"prj_01890a5d-ac96-774b-bcce-000000000001","repository":"acme/Web","branch":null,"name":null,"short_id":null,"repository_facts":null,"consultation":null,"state":"running","continued_run":null,"dismissed_runs":[],"dismissed_items":[],"step":null,"problem":null,"unsaved":null,"approvals_mark":"4f53cda18c2baa0c","account_group":"default","created_at":"2026-12-01T00:00:00.000Z","updated_at":"2026-12-01T00:00:00.000Z"}"`);
  });

  it("どの欄も持つ行は、状態に合う欄だけを決まった並びで出す", async () => {
    const at = setup();
    for (const name of ["session_pause", "context_extension", "local_environment", "session_move"] as const) at.turnOn(name);
    at.session({ ...FULL, session_id: sessionOf(1), state: "running" });
    at.session({ ...FULL, session_id: sessionOf(2), state: "stopping", instruction: "stop" });
    at.session({ ...FULL, session_id: sessionOf(3), state: "paused" });
    expect(shapeOf(await at.listed())).toMatchInlineSnapshot(`
      "{"machine_id":"mch_01890a5d-ac96-774b-bcce-000000000001","session_id":"ses_01890a5d-ac96-774b-bcce-000000000001","project_id":"prj_01890a5d-ac96-774b-bcce-000000000001","repository":"acme/Web","branch":"topic","name":"acme の開発","short_id":7,"repository_facts":{"ndf":true,"branches":["main"]},"consultation":{"theme_id":"thm_01890a5d-ac96-774b-bcce-000000000001","push":{"commit":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","state":"pushed","problem":null},"handover":{"project_id":"prj_01890a5d-ac96-774b-bcce-000000000001","repository":"acme/web","private":true,"count":1,"state":"waiting","urls":[],"problem":null}},"state":"running","continued_run":{"issue":12,"run_updated_at":"2026-12-01T00:00:00.000Z","state":"starting","problem":null,"at":"2026-12-01T00:00:00.000Z"},"dismissed_runs":[{"issue":3,"until":"2026-12-01T00:00:00.000Z"}],"dismissed_items":[{"repo":"web","name":"#4","reason":null}],"queue_order":{"order_id":"01890a5d-ac96-774b-bcce-000000000005","repo":"web","github":"acme/web","names":["#1"],"state":"applied","problem":null,"at":"2026-12-01T00:00:00.000Z"},"queue_adds":[{"add_id":"01890a5d-ac96-774b-bcce-000000000006","github":"acme/web","tracker":"github","number":8,"how":{"kind":"run_once"},"state":"pending","problem":null,"at":"2026-12-01T00:00:00.000Z"}],"resumed_at":"2026-12-01T00:00:00.000Z","restarting":true,"standby_at":"2026-12-01T00:00:00.000Z","pausable":true,"secret_ids":["sec_01890a5d-ac96-774b-bcce-000000000001"],"clouds":["aws"],"live_secrets":true,"project_image":{"code":"build_failed","text":""},"docker_problem":"起こせない","continue_from":{"session_id":"ses_01890a5d-ac96-774b-bcce-00000000005a","name":"handoff"},"step":null,"problem":null,"unsaved":null,"stop_left":{"unpushed":[],"runs":[1]},"stopped_local_env":"acme-env","approvals_mark":"4f53cda18c2baa0c","moving_to":"mch_01890a5d-ac96-774b-bcce-000000000002","moved_to":"mch_01890a5d-ac96-774b-bcce-000000000002","moved_from":"mch_01890a5d-ac96-774b-bcce-000000000002","carry_settled":true,"context_extension":{"wait_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","until":"2099-01-01T00:00:00.000Z","answer":null,"result":null},"account_group":"default","created_at":"2026-12-01T00:00:00.000Z","updated_at":"2026-12-01T00:00:00.000Z"}
      {"machine_id":"mch_01890a5d-ac96-774b-bcce-000000000001","session_id":"ses_01890a5d-ac96-774b-bcce-000000000002","project_id":"prj_01890a5d-ac96-774b-bcce-000000000001","repository":"acme/Web","branch":"topic","name":"acme の開発","short_id":7,"repository_facts":{"ndf":true,"branches":["main"]},"consultation":{"theme_id":"thm_01890a5d-ac96-774b-bcce-000000000001","push":{"commit":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","state":"pushed","problem":null},"handover":{"project_id":"prj_01890a5d-ac96-774b-bcce-000000000001","repository":"acme/web","private":true,"count":1,"state":"waiting","urls":[],"problem":null}},"state":"stopping","continued_run":{"issue":12,"run_updated_at":"2026-12-01T00:00:00.000Z","state":"starting","problem":null,"at":"2026-12-01T00:00:00.000Z"},"dismissed_runs":[{"issue":3,"until":"2026-12-01T00:00:00.000Z"}],"dismissed_items":[{"repo":"web","name":"#4","reason":null}],"queue_order":{"order_id":"01890a5d-ac96-774b-bcce-000000000005","repo":"web","github":"acme/web","names":["#1"],"state":"applied","problem":null,"at":"2026-12-01T00:00:00.000Z"},"queue_adds":[{"add_id":"01890a5d-ac96-774b-bcce-000000000006","github":"acme/web","tracker":"github","number":8,"how":{"kind":"run_once"},"state":"pending","problem":null,"at":"2026-12-01T00:00:00.000Z"}],"resumed_at":"2026-12-01T00:00:00.000Z","restarting":true,"force":true,"secret_ids":["sec_01890a5d-ac96-774b-bcce-000000000001"],"clouds":["aws"],"live_secrets":true,"project_image":{"code":"build_failed","text":""},"docker_problem":"起こせない","continue_from":{"session_id":"ses_01890a5d-ac96-774b-bcce-00000000005a","name":"handoff"},"step":null,"problem":null,"unsaved":null,"stop_left":{"unpushed":[],"runs":[1]},"stopped_local_env":"acme-env","approvals_mark":"4f53cda18c2baa0c","moving_to":"mch_01890a5d-ac96-774b-bcce-000000000002","moved_to":"mch_01890a5d-ac96-774b-bcce-000000000002","moved_from":"mch_01890a5d-ac96-774b-bcce-000000000002","carry_settled":true,"account_group":"default","created_at":"2026-12-01T00:00:00.000Z","updated_at":"2026-12-01T00:00:00.000Z"}
      {"machine_id":"mch_01890a5d-ac96-774b-bcce-000000000001","session_id":"ses_01890a5d-ac96-774b-bcce-000000000003","project_id":"prj_01890a5d-ac96-774b-bcce-000000000001","repository":"acme/Web","branch":"topic","name":"acme の開発","short_id":7,"repository_facts":{"ndf":true,"branches":["main"]},"consultation":{"theme_id":"thm_01890a5d-ac96-774b-bcce-000000000001","push":{"commit":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","state":"pushed","problem":null},"handover":{"project_id":"prj_01890a5d-ac96-774b-bcce-000000000001","repository":"acme/web","private":true,"count":1,"state":"waiting","urls":[],"problem":null}},"state":"paused","continued_run":{"issue":12,"run_updated_at":"2026-12-01T00:00:00.000Z","state":"starting","problem":null,"at":"2026-12-01T00:00:00.000Z"},"dismissed_runs":[{"issue":3,"until":"2026-12-01T00:00:00.000Z"}],"dismissed_items":[{"repo":"web","name":"#4","reason":null}],"queue_order":{"order_id":"01890a5d-ac96-774b-bcce-000000000005","repo":"web","github":"acme/web","names":["#1"],"state":"applied","problem":null,"at":"2026-12-01T00:00:00.000Z"},"queue_adds":[{"add_id":"01890a5d-ac96-774b-bcce-000000000006","github":"acme/web","tracker":"github","number":8,"how":{"kind":"run_once"},"state":"pending","problem":null,"at":"2026-12-01T00:00:00.000Z"}],"resumed_at":"2026-12-01T00:00:00.000Z","restarting":true,"paused_at":"2026-12-01T00:00:00.000Z","secret_ids":["sec_01890a5d-ac96-774b-bcce-000000000001"],"clouds":["aws"],"live_secrets":true,"project_image":{"code":"build_failed","text":""},"docker_problem":"起こせない","continue_from":{"session_id":"ses_01890a5d-ac96-774b-bcce-00000000005a","name":"handoff"},"step":null,"problem":null,"unsaved":null,"stop_left":{"unpushed":[],"runs":[1]},"stopped_local_env":"acme-env","approvals_mark":"4f53cda18c2baa0c","moving_to":"mch_01890a5d-ac96-774b-bcce-000000000002","moved_to":"mch_01890a5d-ac96-774b-bcce-000000000002","moved_from":"mch_01890a5d-ac96-774b-bcce-000000000002","carry_settled":true,"account_group":"default","created_at":"2026-12-01T00:00:00.000Z","updated_at":"2026-12-01T00:00:00.000Z"}"
    `);
  });

  it("トグルが Off なら、一時停止・延長・検証環境・移したコピーの欄を出さない。空の組は出さない", async () => {
    const at = setup();
    for (const name of ["session_pause", "context_extension", "local_environment", "session_move"] as const) at.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name, on: false, updated_at: AT }));
    at.session({ ...FULL, session_id: SES, secret_ids: [], clouds: [] });
    expect(shapeOf(await at.listed())).toMatchInlineSnapshot(`"{"machine_id":"mch_01890a5d-ac96-774b-bcce-000000000001","session_id":"ses_01890a5d-ac96-774b-bcce-000000000051","project_id":"prj_01890a5d-ac96-774b-bcce-000000000001","repository":"acme/Web","branch":"topic","name":"acme の開発","short_id":7,"repository_facts":{"ndf":true,"branches":["main"]},"consultation":{"theme_id":"thm_01890a5d-ac96-774b-bcce-000000000001","push":{"commit":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","state":"pushed","problem":null},"handover":{"project_id":"prj_01890a5d-ac96-774b-bcce-000000000001","repository":"acme/web","private":true,"count":1,"state":"waiting","urls":[],"problem":null}},"state":"running","continued_run":{"issue":12,"run_updated_at":"2026-12-01T00:00:00.000Z","state":"starting","problem":null,"at":"2026-12-01T00:00:00.000Z"},"dismissed_runs":[{"issue":3,"until":"2026-12-01T00:00:00.000Z"}],"dismissed_items":[{"repo":"web","name":"#4","reason":null}],"queue_order":{"order_id":"01890a5d-ac96-774b-bcce-000000000005","repo":"web","github":"acme/web","names":["#1"],"state":"applied","problem":null,"at":"2026-12-01T00:00:00.000Z"},"queue_adds":[{"add_id":"01890a5d-ac96-774b-bcce-000000000006","github":"acme/web","tracker":"github","number":8,"how":{"kind":"run_once"},"state":"pending","problem":null,"at":"2026-12-01T00:00:00.000Z"}],"resumed_at":"2026-12-01T00:00:00.000Z","restarting":true,"standby_at":"2026-12-01T00:00:00.000Z","live_secrets":true,"project_image":{"code":"build_failed","text":""},"docker_problem":"起こせない","continue_from":{"session_id":"ses_01890a5d-ac96-774b-bcce-00000000005a","name":"handoff"},"step":null,"problem":null,"unsaved":null,"stop_left":{"unpushed":[],"runs":[1]},"approvals_mark":"4f53cda18c2baa0c","moving_to":"mch_01890a5d-ac96-774b-bcce-000000000002","moved_to":"mch_01890a5d-ac96-774b-bcce-000000000002","moved_from":"mch_01890a5d-ac96-774b-bcce-000000000002","account_group":"default","created_at":"2026-12-01T00:00:00.000Z","updated_at":"2026-12-01T00:00:00.000Z"}"`);
  });
});

describe("nd ランタイムへ渡す指示（現状固定）", () => {
  const rows = (at: ReturnType<typeof setup>) => {
    at.session({ ...FULL, session_id: sessionOf(1), state: "preparing", instruction: "start", moved_from: undefined, moving_to: undefined, moved_to: undefined });
    at.session({ session_id: sessionOf(2), state: "preparing", instruction: "start" });
    at.session({ session_id: sessionOf(3), instruction: "run", continued_run: CONTINUED });
    at.session({ session_id: sessionOf(4), instruction: "push", consultation: CONSULTATION, push: { commit: "b".repeat(40), base: "c".repeat(40), state: "pushing", problem: null } });
    at.session({ session_id: sessionOf(5), instruction: "push", consultation: CONSULTATION, push: { commit: "b".repeat(40), state: "pushing", problem: null } });
    at.session({ session_id: sessionOf(6), instruction: "hand", consultation: CONSULTATION, handover: HANDOVER });
    at.session({ session_id: sessionOf(7), state: "stopping", instruction: "stop", force: true });
    at.session({ session_id: sessionOf(8), state: "deleting", instruction: "delete", force: true, confirmed: { changes: 1, commits: 0, stashes: 0, unknown: false } });
    at.session({ session_id: sessionOf(9), instruction: "pause", force: true });
    at.session({ session_id: sessionOf(10) });
  };
  const given = async (at: ReturnType<typeof setup>, able: boolean) => {
    const machine = at.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
    return (await sessionInstructions(at.db, machine, { withPauses: able, withExtension: able, withForces: able, withMoves: able, withMaterials: able, withCloudTokens: able, withHandoffs: able, withLanguages: able, withHandovers: able, withClis: able, withRuns: able, withConsultations: able, withTeams: able, withSecrets: true, nowMs: at.now.ms })).instructions;
  };

  it("どの機能も扱える版へは、指示の種類に合う欄だけを決まった並びで添える", async () => {
    const at = setup();
    rows(at);
    expect(shapeOf(await given(at, true))).toMatchInlineSnapshot(`
      "{"session_id":"ses_01890a5d-ac96-774b-bcce-000000000001","generation":1,"kind":"start","repository":"acme/Web","branch":"topic","confirmed":null,"team_id":"team_01890a5d-ac96-774b-bcce-000000000001","secrets":true,"clis":["aws"],"cloud_tokens":true,"handoff":true,"language":"ja","context_extension":true,"consultation":{"theme_id":"thm_01890a5d-ac96-774b-bcce-000000000001","web":true},"materials":[]}
      {"session_id":"ses_01890a5d-ac96-774b-bcce-000000000002","generation":1,"kind":"start","repository":"acme/Web","branch":null,"confirmed":null,"team_id":"team_01890a5d-ac96-774b-bcce-000000000001","language":"ja","context_extension":true}
      {"session_id":"ses_01890a5d-ac96-774b-bcce-000000000003","generation":1,"kind":"run","repository":"acme/Web","branch":null,"confirmed":null,"team_id":"team_01890a5d-ac96-774b-bcce-000000000001","issue":12}
      {"session_id":"ses_01890a5d-ac96-774b-bcce-000000000004","generation":1,"kind":"push","repository":"acme/Web","branch":null,"confirmed":null,"team_id":"team_01890a5d-ac96-774b-bcce-000000000001","consultation":{"theme_id":"thm_01890a5d-ac96-774b-bcce-000000000001","web":true},"commit":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","base":"cccccccccccccccccccccccccccccccccccccccc"}
      {"session_id":"ses_01890a5d-ac96-774b-bcce-000000000005","generation":1,"kind":"push","repository":"acme/Web","branch":null,"confirmed":null,"team_id":"team_01890a5d-ac96-774b-bcce-000000000001","consultation":{"theme_id":"thm_01890a5d-ac96-774b-bcce-000000000001","web":true},"commit":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}
      {"session_id":"ses_01890a5d-ac96-774b-bcce-000000000006","generation":1,"kind":"hand","repository":"acme/Web","branch":null,"confirmed":null,"team_id":"team_01890a5d-ac96-774b-bcce-000000000001","handover":{"repository":"acme/web","private":true,"texts":{"issues":[{"title":"題","body":"本文"}],"mvv":null}},"consultation":{"theme_id":"thm_01890a5d-ac96-774b-bcce-000000000001","web":true}}
      {"session_id":"ses_01890a5d-ac96-774b-bcce-000000000007","generation":1,"kind":"stop","repository":"acme/Web","branch":null,"confirmed":null,"team_id":"team_01890a5d-ac96-774b-bcce-000000000001","force":true}
      {"session_id":"ses_01890a5d-ac96-774b-bcce-000000000008","generation":1,"kind":"delete","repository":"acme/Web","branch":null,"confirmed":{"changes":1,"commits":0,"stashes":0,"unknown":false},"team_id":"team_01890a5d-ac96-774b-bcce-000000000001","force":true}
      {"session_id":"ses_01890a5d-ac96-774b-bcce-000000000009","generation":1,"kind":"pause","repository":"acme/Web","branch":null,"confirmed":null,"team_id":"team_01890a5d-ac96-774b-bcce-000000000001"}"
    `);
  });

  it("どの機能も扱えない版へは、扱える指示だけを、添える欄を減らして渡す", async () => {
    const at = setup();
    rows(at);
    expect(shapeOf(await given(at, false))).toMatchInlineSnapshot(`
      "{"session_id":"ses_01890a5d-ac96-774b-bcce-000000000002","generation":1,"kind":"start","repository":"acme/Web","branch":null,"confirmed":null}
      {"session_id":"ses_01890a5d-ac96-774b-bcce-000000000007","generation":1,"kind":"stop","repository":"acme/Web","branch":null,"confirmed":null}
      {"session_id":"ses_01890a5d-ac96-774b-bcce-000000000008","generation":1,"kind":"delete","repository":"acme/Web","branch":null,"confirmed":{"changes":1,"commits":0,"stashes":0,"unknown":false}}"
    `);
  });
});
