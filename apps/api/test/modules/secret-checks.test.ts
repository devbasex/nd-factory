import type { SecretCheckResultRequest } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type LocalSessionRow, localSessionCodec, type SecretCheckResult, secretCheckCodec, secretCheckResult, type SecretCheckRow, sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { projectCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { secretCodec, type SecretRow } from "@nd-factory/contracts/rows/secrets";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import type { Principal } from "@nd-factory/core/auth";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { hasSecretChecks, secretChecksList, secretCheckUpdate } from "../../src/modules/local/secret-checks.ts";
import { readMachine } from "../../src/modules/machines/rows.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { bodyOf, heartbeatBody, newEnv, NOW, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MCH2, MEMBER, MEMBER_MCH, mission, OTHER_PRJ, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// シークレットの接続の確認の依頼と結果（#2186。docs/nd-factory/mission-scenarios.md の「接続の確認」と「守り」）。値は作り物で、フロントと同じ secrets.create を通す

const ME = human(OWNER);
const VALUE = "example-secret-value-2186";
const CAPABLE = { runtime_version: "2026.1225.1200", runtime_features: ["secret_check"] };
const TALK = `ses_${uuid(0x52)}` as const;
const at = (ms: number) => new Date(ms).toISOString();
const flagOff = (ms: number) => writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "mission_scenarios", on: false, updated_at: at(ms) });
const talk = (ms: number, machine_id: string = MCH) =>
  writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id, container_id: TALK, session_id: "organizer-1", name: "", role: "organizer", started_at: at(ms), files: {}, next_seq: 1, expire_at: ms / 1000 + 86_400 } as LocalSessionRow);
const missionSession = { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true as const };

/** 確認を打てる PC と、依頼を出した会話（ミッションのセッション）がある所から始める。シークレットを渡すセッションは placed で足す */
async function setup() {
  const logs: string[] = [];
  const w = world({ encrypt: async () => ({ ciphertext: new Uint8Array([1, 2, 3]) }), logSink: (line) => logs.push(line) });
  w.machine(MCH, OWNER, CAPABLE);
  w.session({ session_id: TALK, consultation: missionSession });
  w.table.seed("local", talk(T0));
  const db = grantedDb(w.db);
  const deps = { flags: featureFlagsOf(db, w.clock, w.log) };
  const register = async (more: object = {}, holder: object = { holder: "user", project_ids: [PRJ] }): Promise<string> => String((await w.call(ME, "secrets.create", { ...holder, name: "NPM_TOKEN", kind: "env", delivery: "ask", tool: "npm", value: VALUE, ...more })).item["secret_id"]);
  const secretId = await register();
  w.now.ms += 1_000;
  const placed = (over: Partial<SessionContainerRow> = {}, id = secretId) =>
    w.session({ secret_ids: [id] as SessionContainerRow["secret_ids"], secrets_placed: { revision: 0, secret_ids: [id] as never }, live_secrets: true, created_at: at(w.now.ms), ...over });
  const create = (more: object = {}, who: Principal = ME) => w.call(who, "secret_checks.create", { project_id: PRJ, secret_id: secretId, notify: { machine_id: MCH, session_id: TALK }, ...more });
  const machineRow = async (machineId: Id<"mch">, userId = OWNER) => (await readMachine(db, userId, machineId))!;
  const has = async (machineId: Id<"mch"> = MCH) => await hasSecretChecks(deps, db, await machineRow(machineId), w.now.ms);
  const take = async (machineId: Id<"mch"> = MCH) => {
    const { checks, writes } = await secretChecksList(deps, db, await machineRow(machineId), w.clock);
    if (writes.length > 0) expect((await writeAtomically(db, writes)).ok).toBe(true);
    return checks;
  };
  const audit = (targetIds: Readonly<Record<string, unknown>>) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "local_inputs.create", status: 200, reasons: [], outcome: "ok", targetIds });
  const answer = async (check_id: unknown, result: SecretCheckResult, machine: { machine_id: Id<"mch">; user_id: Id<"usr"> } = { machine_id: MCH, user_id: OWNER }) => {
    const outcome = await secretCheckUpdate(db, machine, { check_id, result } as SecretCheckResultRequest, w.clock, audit);
    if (outcome.writes.length > 0) expect((await writeAtomically(db, outcome.writes)).ok).toBe(true);
    return outcome.result;
  };
  const checks = async (who: Principal = ME) => (await w.read(who, "secret_checks.list", {})).items;
  const inputs = () => (w.table.rows("local") as Record<string, unknown>[]).filter((row) => String(row["sk"]).startsWith("INPUT#"));
  const rows = () => (w.table.rows("local") as Record<string, unknown>[]).filter((row) => String(row["sk"]).startsWith("SECRET_CHECK#"));
  return { ...w, logs, secretId, register, placed, create, has, take, answer, checks, inputs, rows };
}

describe("依頼から結果まで", () => {
  it("値を置けたセッションのある PC へ 1 回だけ渡し、結果を一覧と会話に出す。会話には名前と種類と結果の種類だけが届く", async () => {
    const s = await setup();
    s.placed();
    const { item } = await s.create();
    expect(item).toMatchObject({ project_id: PRJ, secret_id: s.secretId, name: "NPM_TOKEN", state: "requested", session: null, result: null });
    expect(await s.has()).toBe(true);
    expect(await s.take()).toEqual([{ check_id: item["check_id"], session_id: SES, generation: 1, tool: "npm", name: "NPM_TOKEN" }]);
    expect(await s.has()).toBe(false);
    expect(await s.take()).toEqual([]);
    expect(await s.checks()).toEqual([expect.objectContaining({ state: "handed", session: { machine_id: MCH, session_id: SES }, result: null })]);

    expect(await s.answer(item["check_id"], "connected")).toBe("recorded");
    expect(await s.checks()).toEqual([expect.objectContaining({ state: "done", result: "connected" })]);
    expect(s.inputs()).toEqual([
      expect.objectContaining({ origin: "secret_entry", container_id: TALK, session_id: "organizer-1", state: "pending", answers: ["シークレット「NPM_TOKEN」（npm の アクセストークン。環境変数）の接続の確認の結果は「接続できた」です。値と相手の応答はここに書きません。"] }),
    ]);
    // 2 回目の結果は受けず、知らせも増えない
    expect(await s.answer(item["check_id"], "wrong_value")).toBe("closed");
    expect(s.inputs()).toHaveLength(1);
  });

  it("結果の種類ごとに、違う文を会話へ送る", async () => {
    const s = await setup();
    s.placed();
    for (const result of secretCheckResult.options) {
      const { item } = await s.create();
      await s.take();
      expect(await s.answer(item["check_id"], result)).toBe("recorded");
    }
    expect(new Set(s.inputs().map((row) => String(row["answers"]))).size).toBe(8);
  });

  it("登録から結果まで通しても、値は会話の入力・依頼の行・操作の記録・ログのどこにも無い", async () => {
    const s = await setup();
    s.placed();
    const { item } = await s.create();
    await s.take();
    await s.answer(item["check_id"], "wrong_value");
    expect(s.rows()).toHaveLength(1);
    expect(JSON.stringify([s.table.rows("local"), s.table.rows("audit"), s.logs, await s.checks()])).not.toContain(VALUE);
  });

  it("知らせる会話を指さないか、会話がもう無ければ、結果だけを残す", async () => {
    const s = await setup();
    s.placed();
    const quiet = await s.create({ notify: undefined });
    await s.take();
    expect(await s.answer(quiet.item["check_id"], "busy")).toBe("recorded");
    const gone = await s.create();
    await s.take();
    s.session({ session_id: TALK, state: "stopped", consultation: missionSession });
    expect(await s.answer(gone.item["check_id"], "busy")).toBe("recorded");
    expect(s.inputs()).toEqual([]);
  });

  it("依頼は 1 日で消える。待っている間に押し直しても、打つのは 1 回だけ", async () => {
    const s = await setup();
    await s.create();
    const { item } = await s.create();
    expect(s.rows()).toEqual([expect.objectContaining({ check_id: item["check_id"], expire_at: s.now.ms / 1000 + 86_400 })]);
    s.now.ms += 86_400_000;
    s.placed();
    expect(await s.has()).toBe(false);
    expect(await s.checks()).toEqual([]);
  });

  it("渡してから 2 分を過ぎたら、結果を受けず、一覧に expired と出す", async () => {
    const s = await setup();
    s.placed();
    const { item } = await s.create();
    await s.take();
    s.now.ms += 120_000;
    expect(await s.checks()).toEqual([expect.objectContaining({ state: "expired", result: null })]);
    expect(await s.answer(item["check_id"], "connected")).toBe("closed");
    expect(s.inputs()).toEqual([]);
  });
});

describe("確認を打つ相手", () => {
  it("動いているセッションが無ければ待ち、始まって値を置けたら渡す", async () => {
    const s = await setup();
    expect((await s.create()).ok).toBe(true);
    expect(await s.has()).toBe(false);
    s.placed({ secrets_placed: undefined });
    expect(await s.has()).toBe(false);
    s.placed();
    expect(await s.has()).toBe(true);
  });

  it("ミッションのセッションと相談のセッションは、同じプロジェクトで値を置けていても相手にしない", async () => {
    const s = await setup();
    await s.create();
    const { mission: _, ...consultation } = missionSession;
    for (const kind of [missionSession, consultation]) {
      s.placed({ consultation: kind });
      expect(await s.has()).toBe(false);
      expect(await s.take()).toEqual([]);
    }
  });

  it("ほかのプロジェクト・止まったセッション・そのシークレットを渡していないセッションは相手にしない", async () => {
    const s = await setup();
    await s.create();
    for (const over of [{ project_id: OTHER_PRJ }, { state: "stopped" as const }, { secret_ids: [] }]) {
      s.placed(over);
      expect(await s.has(), JSON.stringify(over)).toBe(false);
    }
  });

  it("値を入れ替えた直後は、新しい値を置けるまで渡さない", async () => {
    const s = await setup();
    s.placed();
    s.now.ms += 1_000;
    const [secret] = (await s.read(ME, "secrets.list", { holder: "user" })).items;
    expect(await s.call(ME, "secrets.update", { holder: "user", secret_id: s.secretId, version: secret!["version"], value: `${VALUE}-2` }, false)).toMatchObject({ ok: true });
    await s.create();
    expect(await s.has()).toBe(false);
    // 版を上げて届けている途中
    const revised = { secrets_revision: 1, secrets_revised_at: at(s.now.ms + 1) };
    s.placed(revised);
    expect(await s.has()).toBe(false);
    s.placed({ ...revised, secrets_placed: { revision: 1, secret_ids: [s.secretId] as never } });
    expect(await s.has()).toBe(true);
  });

  it("依頼の後に席を外れたら渡さない", async () => {
    const s = await setup();
    s.placed();
    await s.create();
    s.table.remove("teams", { pk: `TEAM#${TEAM}`, sk: `SEAT#${OWNER}` });
    expect(await s.has()).toBe(false);
  });

  it("依頼の後に、渡すプロジェクトから外したシークレットは確かめない", async () => {
    const s = await setup();
    s.placed();
    await s.create();
    expect(await s.has()).toBe(true);
    const [secret] = (await s.read(ME, "secrets.list", { holder: "user" })).items;
    // 外しただけでは値を届け直さないので、置いた値は残っている
    expect(await s.call(ME, "secrets.update", { holder: "user", secret_id: s.secretId, version: secret!["version"], project_ids: [] }, false)).toMatchObject({ ok: true });
    s.placed({ created_at: at(s.now.ms + 1) });
    expect(await s.has()).toBe(false);
  });

  it("渡した PC のほかからの結果は受けない", async () => {
    const s = await setup();
    s.placed();
    const { item } = await s.create();
    expect(await s.answer(item["check_id"], "connected")).toBe("closed");
    await s.take();
    expect(await s.answer(item["check_id"], "connected", { machine_id: MCH2, user_id: OWNER })).toBe("closed");
    expect(await s.answer(item["check_id"], "connected", { machine_id: MEMBER_MCH, user_id: MEMBER })).toBe("closed");
    expect(await s.answer(item["check_id"], "connected")).toBe("recorded");
  });
});

describe("依頼を断る", () => {
  it("委任からは依頼できず、一覧は無いものと同じに見える", async () => {
    const s = await setup();
    await s.create();
    expect(await s.create({}, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await s.read(delegation(OWNER), "secret_checks.list", {})).toEqual(refusal(404, "not_found"));
    expect(s.rows()).toHaveLength(1);
  });

  it("見えないプロジェクトとシークレットと知らせる先は、有るか無いかを知らせずに 404 にする", async () => {
    const s = await setup();
    const notFound = refusal(404, "not_found");
    const missing = (kind: string) => `${kind}_${uuid(0x999)}`;
    // 本人には見えるが、このプロジェクトへは渡さないシークレット
    const elsewhere = await s.register({ name: "ACME_NPM_TOKEN" }, { holder: "user", project_ids: [] });
    for (const more of [{ project_id: OTHER_PRJ }, { project_id: missing("prj") }, { secret_id: missing("sec") }, { secret_id: elsewhere }, { notify: { machine_id: MEMBER_MCH, session_id: TALK } }, { notify: { machine_id: MCH, session_id: missing("ses") } }]) {
      expect(await s.create(more), JSON.stringify(more)).toEqual(notFound);
    }
    // 同じチームの人でも、本人のアカウントのシークレットは見えない
    expect(await s.create({ notify: undefined }, human(MEMBER))).toEqual(notFound);
    expect(await s.checks(human(MEMBER))).toEqual([]);
    expect(s.rows()).toEqual([]);
  });

  it("プロジェクトへ渡すと決めた自分のシークレットでも、そのプロジェクトの席を外れていれば 404 にする", async () => {
    const s = await setup();
    s.table.remove("teams", { pk: `TEAM#${TEAM}`, sk: `SEAT#${OWNER}` });
    expect(await s.create()).toEqual(refusal(404, "not_found"));
  });

  it("同じ名前のほかの置き場が勝つものは、セッションへ渡らないので state_mismatch で断る", async () => {
    const s = await setup();
    const loser = await s.register({}, { holder: "project", project_id: PRJ });
    expect(await s.create({ secret_id: loser })).toEqual(refusal(409, "state_mismatch"));
  });

  it("値の無いものと、ツールの分からないものは state_mismatch で断る", async () => {
    const s = await setup();
    const empty = await s.register({ name: "PYPI_TOKEN", tool: "pypi", value: undefined }, { holder: "project", project_id: PRJ });
    const unknown = await s.register({ name: "ACME_API_KEY", tool: undefined, description: "acme の API" });
    for (const secret_id of [empty, unknown]) expect(await s.create({ secret_id })).toEqual(refusal(409, "state_mismatch"));
  });

  it("トグル mission_scenarios が Off なら断り、前に受けた依頼も渡さない", async () => {
    const s = await setup();
    s.placed();
    await s.create();
    s.table.seed("saas", flagOff(T0));
    // 前に読んだトグルの値の写しが切れるのを待つ
    s.now.ms += 60_000;
    expect(await s.create()).toEqual(refusal(404, "feature_disabled"));
    expect(await s.has()).toBe(false);
    expect(await s.take()).toEqual([]);
  });

  it("使える機能 secret_check を知らせる PC が無いか、値を渡したセッションの PC が知らせなければ、runtime_outdated で断る", async () => {
    const s = await setup();
    const outdated = refusal(409, "runtime_outdated");
    s.placed({ machine_id: MCH2 });
    expect(await s.create()).toEqual(outdated);
    s.machine(MCH2, OWNER, CAPABLE);
    expect(await s.create()).toMatchObject({ ok: true });
    s.placed({ machine_id: MCH2, state: "stopped" });
    for (const machineId of [MCH, MCH2]) s.machine(machineId);
    expect(await s.create()).toEqual(outdated);
  });

  it("ミッションの証明からは、本人と同じに依頼できる", async () => {
    const s = await setup();
    expect(await s.create({}, mission(OWNER))).toMatchObject({ ok: true });
  });
});

describe("HTTP の経路", () => {
  const CHECK = `sck_${uuid(0x91)}` as const;
  const SECRET = `sec_${uuid(0x92)}` as const;
  const LIST = "/v1/machine/secret_checks/list";
  const UPDATE = "/v1/machine/secret_checks/update";
  async function ready() {
    const logs: string[] = [];
    const e = await newEnv({ local: { flags: { isOn: async () => true } }, logSink: (line) => logs.push(line) });
    const common = { schema_version: 1 as const, version: 1, incarnation: INC };
    const past = at(NOW - 60_000);
    const expire_at = NOW / 1000 + 86_400;
    e.table.seed("projects", writeRow(projectCodec, { ...common, project_id: PRJ, name: "acme-web", current_team_id: TEAM, progress_db_state: "none", progress_db_rotation_seq: 0, progress_db_rotation_pending: false, progress_db_rotation_attempts: 0, running_sprints: 0, gh_token_generation: 0, created_at: past } as never));
    e.table.seed("teams", writeRow(seatCodec, { ...common, team_id: TEAM, user_id: OWNER, role: "owner", added_at: past } as never));
    e.table.seed("secrets", writeRow(secretCodec, { ...common, secret_id: SECRET, holder_id: OWNER, name: "NPM_TOKEN", kind: "env", delivery: "ask", project_ids: [PRJ], tool: "npm", has_value: true, value_updated_at: past, updated_by: OWNER, updated_at: past } as SecretRow));
    const container = { ...common, machine_id: MCH, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: at(NOW - 30_000), updated_at: past };
    e.table.seed("local", writeRow(sessionContainerCodec, { ...container, session_id: SES, secret_ids: [SECRET], secrets_placed: { revision: 0, secret_ids: [SECRET] } } as unknown as SessionContainerRow));
    e.table.seed("local", writeRow(sessionContainerCodec, { ...container, session_id: TALK, consultation: missionSession } as unknown as SessionContainerRow));
    e.table.seed("local", talk(NOW));
    e.table.seed("local", writeRow(secretCheckCodec, { ...common, user_id: OWNER, check_id: CHECK, project_id: PRJ, secret_id: SECRET, name: "NPM_TOKEN", kind: "env", tool: "npm", notify: { machine_id: MCH, session_id: TALK }, state: "requested", created_at: past, updated_at: past, expire_at } as SecretCheckRow));
    const last = await send(e, { body: heartbeatBody({}, e.key), features: "secret_check" });
    const token = String(bodyOf(last)["token"]);
    const first = bodyOf(last);
    let nonce = serverNonceOf(last);
    // 形で断った応答は、次の nonce を返さない
    const post = async (path: string, body: object, features = "secret_check") => {
      const response = await send(e, { path, body, token, nonce, features });
      if (response.statusCode === 200) nonce = serverNonceOf(response);
      return response;
    };
    const row = () => e.table.row("local", { pk: `USER#${OWNER}`, sk: `SECRET_CHECK#${CHECK}` }) as Record<string, unknown>;
    return { e, logs, first, post, row };
  }

  it("ハートビートの印で知り、依頼を受け、結果を返すと、会話への文と操作の記録が残る", async () => {
    const s = await ready();
    expect(s.first["has_secret_checks"]).toBe(true);
    const listed = await s.post(LIST, {});
    expect([listed.statusCode, bodyOf(listed)["checks"]]).toEqual([200, [{ check_id: CHECK, session_id: SES, generation: 1, tool: "npm", name: "NPM_TOKEN" }]]);
    expect(s.row()).toMatchObject({ state: "handed" });
    const updated = await s.post(UPDATE, { check_id: CHECK, result: "unreachable" });
    expect([updated.statusCode, bodyOf(updated)["result"]]).toEqual([200, "recorded"]);
    expect(s.row()).toMatchObject({ state: "done", result: "unreachable" });
    const audits = s.e.table.rows("audit") as Record<string, unknown>[];
    for (const operation of ["machine.secret_checks.list", "machine.secret_checks.update"]) expect(JSON.stringify(audits.filter((one) => one["operation"] === operation))).toContain(CHECK);
    expect(audits.filter((one) => one["operation"] === "local_inputs.create")).toHaveLength(1);
    expect((s.e.table.rows("local") as Record<string, unknown>[]).filter((one) => String(one["sk"]).startsWith("INPUT#"))).toEqual([expect.objectContaining({ origin: "secret_entry", container_id: TALK })]);
  });

  it("使える機能 secret_check を知らせない nd ランタイムには、印も依頼も渡さない", async () => {
    const s = await ready();
    const beat = await s.post("/v1/machine/heartbeats/create", heartbeatBody({}, s.e.key), "mission");
    expect(beat.statusCode).toBe(200);
    expect(bodyOf(beat)).not.toHaveProperty("has_secret_checks");
    expect(bodyOf(await s.post(LIST, {}, "mission"))["checks"]).toEqual([]);
    expect(s.row()).toMatchObject({ state: "requested" });
  });

  it("値か相手の応答を足した結果と、決めた種類のほかの結果は 400 で断り、中身をどこにも残さない", async () => {
    const s = await ready();
    await s.post(LIST, {});
    for (const body of [{ check_id: CHECK, result: "wrong_value", output: VALUE }, { check_id: CHECK, result: VALUE }]) expect((await s.post(UPDATE, body)).statusCode).toBe(400);
    expect(s.row()).toMatchObject({ state: "handed" });
    expect(JSON.stringify([s.e.table.rows("local"), s.e.table.rows("audit"), s.logs])).not.toContain(VALUE);
  });

  it("マシンの経路から依頼は作れない", async () => {
    const s = await ready();
    for (const path of ["/v1/secret_checks/create", "/v1/machine/secret_checks/create"]) expect((await s.post(path, { project_id: PRJ, secret_id: SECRET })).statusCode, path).toBe(404);
  });
});
