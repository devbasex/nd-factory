import { FEATURE_FLAG_NAMES, FEATURE_FLAGS } from "@nd-factory/contracts/feature-flags";
import { heartbeatResponse, missionTokensResponse } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { machineCountCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { settingsBackupCodec } from "@nd-factory/contracts/rows/local/settings-backups";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { pluginCodec, userCodec } from "@nd-factory/contracts/rows/users";
import { createClock } from "@nd-factory/core/clock";
import { verifyResponse } from "@nd-factory/core/response-signature";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { describe, expect, it, vi } from "vitest";
import { makeInstallation } from "../../../../packages/core/test/fakes/response-keys.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { API_URL, HEARTBEAT_PATH, machineKeyOf, MCH as HARNESS_MCH, nextJti, NOW, OWNER as HARNESS_OWNER } from "./machine-harness.ts";
import { DAY, isoOf, RUNNING, seedInputs, seedSessions, sesOf as realSes } from "./read-units-harness.ts";
import { BEAT_MS, defineSettings, pcOf } from "./short-heartbeat-harness.ts";
import { human, id, INC, MCH, MCH2, MEMBER, OWNER, PRJ, SES, TEAM, uuid, world } from "./world.ts";

// ハートビートの短い道・報告を書く道・全部を読む道（docs/nd-factory/detail/machine-sending.md の「短い道」、#3578）

const ME = human(OWNER);
const TEAM_B = id("team", 7);
const SES_B = `ses_${uuid(0x52)}`;
const base = { schema_version: 1, version: 1, incarnation: INC } as const;
type World = ReturnType<typeof world>;

const running = (...ids: string[]) => ({ containers: { state: "ready", sessions: ids.map((session_id) => ({ session_id, state: "running" })) } });
/** どの回も読み直しを要らないように、番号と名前を持つ動いているセッション */
const session = (w: World, over: Partial<SessionContainerRow> = {}) => w.session({ short_id: 1, name: "acme の実装", ...over } as Partial<SessionContainerRow>);

/** 2 つのチームのセッションが 1 つずつ動く PC */
async function twoTeams(on: boolean) {
  const w = world();
  w.seat(TEAM, MEMBER, "owner");
  w.table.seed("teams", { ...w.table.row("teams", { pk: `TEAM#${TEAM}`, sk: "TEAM" })!, pk: `TEAM#${TEAM_B}`, team_id: TEAM_B } as never);
  w.seat(TEAM_B, OWNER, "owner");
  w.seat(TEAM_B, MEMBER, "owner");
  session(w);
  session(w, { session_id: SES_B as SessionContainerRow["session_id"], short_id: 2, team_id: TEAM_B } as Partial<SessionContainerRow>);
  const pc = await pcOf(w, { on, report: running(SES, SES_B) });
  return { w, pc, isStopping: (session_id: string) => pc.container(session_id)["instruction"] === "stop" };
}

describe("席の確かめ", () => {
  it("短い道は、動いているセッションのチームの席だけを PC の印から選んで、毎回強整合で確かめる", async () => {
    const { pc } = await twoTeams(true);
    await pc.quiet();
    expect(pc.mark()["running_team_ids"]).toEqual([TEAM, TEAM_B].sort());
    for (let n = 0; n < 3; n += 1) {
      await pc.beat();
      expect(pc.isShort()).toBe(true);
      expect(pc.read().kinds["teams SEAT"]).toMatchObject({ rows: 2, units: 2 });
    }
  });

  it.each([
    ["席を外す", (w: World) => w.read(human(MEMBER), "seats.delete", { team_id: TEAM_B, user_id: OWNER, version: 1 })],
    ["抜ける", (w: World) => w.read(ME, "seats.leave", { team_id: TEAM_B })],
    ["チームの削除", (w: World) => w.read(ME, "teams.delete", { team_id: TEAM_B, version: 1 })],
  ])("%sと、次の回に、席を失ったチームのセッションだけへ停止の指示が出る", async (_name, lose) => {
    const { w, pc, isStopping } = await twoTeams(true);
    await pc.quiet();
    expect(await lose(w)).toMatchObject({ ok: true });
    expect((await pc.beat()).body).toMatchObject({ has_session_instructions: true });
    expect([isStopping(SES_B), isStopping(SES)]).toEqual([true, false]);
  });

  it("退会では、席がすべて無くなるので、次の回に、動いているどのセッションへも停止の指示が出る", async () => {
    const { w, pc, isStopping } = await twoTeams(true);
    await pc.quiet();
    expect(await w.call(ME, "users.delete", { version: w.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" })!["version"] })).toEqual({ ok: true, item: { user_id: OWNER } });
    expect((await pc.beat()).body).toMatchObject({ has_session_instructions: true });
    expect([isStopping(SES_B), isStopping(SES)]).toEqual([true, true]);
  });

  it("短い道の後に始まったセッションのチームも、次から確かめる", async () => {
    const w = world();
    w.seat(TEAM, MEMBER, "owner");
    const pc = await pcOf(w, { on: true });
    await pc.quiet();
    session(w);
    await pc.quiet(running(SES));
    await w.unseat(TEAM, OWNER);
    await pc.beat(running(SES));
    expect(pc.container(SES)["instruction"]).toBe("stop");
  });
});

/** 書いてから、応答に part が載るまでの回数。載らなければ null */
async function beatsUntil(pc: Awaited<ReturnType<typeof pcOf>>, part: string, max = 31): Promise<number | null> {
  for (let n = 1; n <= max; n += 1) if ((await pc.beat()).body[part] !== undefined) return n;
  return null;
}

describe("PC への頼み", () => {
  it.each([
    ["認証のログイン", "has_auth_logins", (w: World) => w.call(ME, "ndf_auth_logins.create", { machine_id: MCH, kind: "claude", name: "main" })],
    ["PC の設定の変更", "has_ndf_setting_changes", (w: World) => w.call(ME, "ndf_setting_changes.create", { machine_id: MCH, scope: "pc", key: "run.repairs", value: "3", expected: null })],
    ["停止の指示", "has_session_instructions", (w: World) => w.read(ME, "session_containers.stop", { machine_id: MCH, session_id: SES })],
  ])("%sは、短い道が続いていても次の回で渡る", async (_name, part, ask) => {
    const w = world();
    session(w);
    await defineSettings(w);
    const pc = await pcOf(w, { on: true, report: running(SES) });
    await pc.quiet();
    expect(await ask(w)).toMatchObject({ ok: true });
    expect(await beatsUntil(pc, part)).toBe(1);
  });

  it("会話への入力は、短い道が続いていても次の回で渡り、渡し終わるまで短い道に戻らない", async () => {
    const w = world();
    session(w);
    const talk = { container_id: SES, session_id: "organizer-1", name: "acme", role: "organizer", started_at: isoOf(NOW) };
    const pc = await pcOf(w, { on: true, report: { ...running(SES), sessions: [talk] } });
    await pc.quiet();
    expect(await w.call(ME, "local_inputs.create", { machine_id: MCH, container_id: SES, session_id: "organizer-1", question_id: null, answers: ["続けて"] })).toMatchObject({ ok: true });
    expect((await pc.beat()).body["has_inputs"]).toBe(true);
    expect((await pc.beat()).body["has_inputs"]).toBe(true);
  });

  it("60 秒ごとの全部の読みに当たる回の前に届いた入力も、その回で渡る", async () => {
    const w = world();
    session(w);
    const talk = { container_id: SES, session_id: "organizer-1", name: "acme", role: "organizer", started_at: isoOf(NOW) };
    const pc = await pcOf(w, { on: true, report: { ...running(SES), sessions: [talk] } });
    await pc.quiet();
    expect(await w.call(ME, "local_inputs.create", { machine_id: MCH, container_id: SES, session_id: "organizer-1", question_id: null, answers: ["続けて"] })).toMatchObject({ ok: true });
    expect((await pc.beat({}, 60_000)).body["has_inputs"]).toBe(true);
  });
});

const HOME = id("prj", 0x30);
const AT = "2026-12-01T00:00:00.000Z";

/** 利用者の区切りに置く行を書く操作の、前の用意と書き込み */
const OWNER_ROWS = {
  ユーザーの設定: {
    part: "has_ndf_setting_changes",
    seed: defineSettings,
    write: (w: World) => w.call(ME, "ndf_setting_changes.create", { machine_id: MCH, scope: "user", key: "run.repairs", value: "3", expected: null }),
  },
  シークレットの確かめ: {
    part: "has_secret_checks",
    seed: async (w: World) => {
      const { item } = await w.call(ME, "secrets.create", { holder: "user", project_ids: [PRJ], name: "NPM_TOKEN", kind: "env", delivery: "ask", tool: "npm", value: "作り物の値" });
      const secret_ids = [String(item["secret_id"])];
      session(w, { secret_ids, secrets_placed: { revision: 0, secret_ids }, live_secrets: true, created_at: isoOf(NOW) } as unknown as Partial<SessionContainerRow>);
    },
    write: (w: World) => w.call(ME, "secret_checks.create", { project_id: PRJ, secret_id: (w.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` })!["secret_ids"] as string[])[0] }),
  },
  設定の控え: {
    part: "has_settings_backup",
    seed: async (w: World) => {
      w.project(HOME, TEAM);
      w.table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: id("repo", 0x30), project_id: HOME, github_repo: "acme/ndf-home", installation_id: 1001, primary: true, added_at: AT }));
      w.table.seed("users", writeRow(userCodec, { ...base, user_id: OWNER, login_count: 1, display_name: "acme-dev", language: "ja", created_at: AT, work_project_id: HOME }));
      w.table.seed("local", writeRow(settingsBackupCodec, { ...base, user_id: OWNER, project_id: HOME, server_id: uuid(0x55), state: "stopped", digest: "e".repeat(64), commit: "a".repeat(40), pull_number: 8, checked_at: AT, handed: null, updated_at: AT }));
    },
    write: (w: World) => w.read(ME, "settings_backups.overwrite", { project_id: HOME, commit: "b".repeat(40) }),
  },
} as const;

const github = {
  installation: async () => null,
  contents: async () => ({ query: async (selection: string) => (selection === "visibility" ? { visibility: "PRIVATE" } : { home: { target: { oid: "b".repeat(40) } } }) }),
} as unknown as GithubApp;

describe("利用者の区切りに置く行", () => {
  it.each(Object.entries(OWNER_ROWS))("%sの書き込みは、全部を読む道だけを通すときと同じ、次の回で渡る", async (_name, { part, seed, write }) => {
    const waited = [];
    for (const on of [true, false]) {
      const w = world({ github, encrypt: async () => ({ ciphertext: new Uint8Array([1]) }) });
      session(w);
      await seed(w);
      const pc = await pcOf(w, { on, report: running(SES) });
      await pc.quiet();
      expect(await write(w)).toMatchObject({ ok: true });
      waited.push(await beatsUntil(pc, part));
    }
    expect(waited).toEqual([1, 1]);
  });

  it("持ち主のほかの PC の asks も進み、ほかの人の PC では進まない", async () => {
    const w = world();
    await defineSettings(w);
    const other = (machine_id: string) => w.table.row("local", { pk: `MACHINE#${machine_id}`, sk: "MARK" })?.["asks"];
    await w.call(ME, "ndf_setting_changes.create", { machine_id: MCH, scope: "user", key: "run.repairs", value: "3", expected: null });
    expect([other(MCH), other(MCH2), other(id("mch", 3))]).toEqual([1, 1, undefined]);
  });

  it("ミッションの証明は、PC が求めた要求の応答で渡り、ハートビートの道によらない", async () => {
    for (const on of [true, false]) {
      const w = world();
      session(w, { consultation: { theme_id: `thm_${uuid(1)}`, web: false, mission: true } } as Partial<SessionContainerRow>);
      const pc = await pcOf(w, { on, report: running(SES) });
      pc.flag("mission_token", true);
      await pc.quiet();
      const key = await createOpeningKey("mission-token");
      const { status, body } = await pc.request("mission_tokens/create", { session_id: SES, generation: 1, public_key: key.publicKey });
      expect([status, missionTokensResponse.parse(body).sealed === null]).toEqual([200, false]);
      expect(w.table.row("local", { pk: `USER#${OWNER}`, sk: `MISSION#${SES}` })).toBeDefined();
    }
  });
});

describe("進め方の変更（#3814）", () => {
  const SAVED = { display_name: "acme-dev", locale: "ja", time_zone: "UTC" } as const;
  const save = async (w: World, over: Record<string, unknown>) => {
    const { version } = w.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" })!;
    expect(await w.read(ME, "users.update", { ...SAVED, ...over, version })).toMatchObject({ ok: true });
  };
  /** トグル guide.beginner_mode が On で、動いているセッションのある PC */
  async function guided(on: boolean) {
    const w = world();
    session(w);
    const pc = await pcOf(w, { on, report: running(SES) });
    pc.flag("guide.beginner_mode", true);
    // 登録のときに読んだトグルの値の控え（30 秒）が切れるまで進める
    await pc.beat({}, 60_000);
    await pc.quiet();
    return { w, pc };
  }

  it.each([
    ["On で短い道が続いていても", true],
    ["Off でも今までどおり", false],
  ])("change_marks が %s、次のハートビートの応答が新しい guide_mode を返す", async (_name, on) => {
    const { w, pc } = await guided(on);
    for (const guide_mode of ["beginner", "standard"]) {
      await save(w, { guide_mode });
      expect((await pc.beat()).body["guide_mode"]).toBe(guide_mode);
      await pc.quiet();
    }
    expect("settled_beat" in pc.mark()).toBe(on);
  });

  it("進め方が変わらない設定の更新では asks を進めず、短い道が続く", async () => {
    const { w, pc } = await guided(true);
    await save(w, { guide_mode: "beginner" });
    await pc.quiet();
    const { asks } = pc.mark();
    for (const over of [{ color_theme: "monokai" }, { guide_mode: "beginner" }]) {
      await save(w, over);
      expect(pc.mark()["asks"]).toBe(asks);
      await pc.beat();
      expect(pc.isShort()).toBe(true);
    }
  });
});

describe("asks を進めない変化", () => {
  it.each([
    ["フィーチャートグルの切り替え", (_w: World, pc: Awaited<ReturnType<typeof pcOf>>) => pc.flag("plugins", false), (body: Record<string, unknown>) => (body["feature_flags"] as { name: string; on: boolean }[]).some(({ name, on }) => name === "plugins" && !on)],
    ["プロジェクトの設定の写し", (w: World) => w.project(PRJ, TEAM, { name: "acme-renamed" }), (body: Record<string, unknown>) => JSON.stringify(body["session_projects"] ?? "").includes("acme-renamed")],
    [
      "プラグインの変更",
      (w: World) =>
        w.table.seed("users", writeRow(pluginCodec, { ...base, plugin_id: `plg_${uuid(1)}`, user_id: OWNER, name: "release-notes", kind: "skill", source: "github", repository: "acme/skills", path: "skills/release-notes", commit_sha: "a".repeat(40), contents: [], enabled: true, scope: { kind: "all", excluded_project_ids: [] }, added_via: { channel: "mcp", agent: true }, created_at: AT })),
      (body: Record<string, unknown>) => JSON.stringify(body["session_plugins"] ?? "").includes("release-notes"),
    ],
  ])("%sは、短い道が続いていても 60 秒以内に渡る", async (_name, change, has) => {
    const w = world();
    session(w);
    const pc = await pcOf(w, { on: true, report: running(SES) });
    pc.flag("plugins", true);
    await pc.quiet();
    // 全部を読んだ直後に書く。いちばん長く待つ場合である
    while (pc.isShort()) await pc.beat();
    change(w, pc);
    const from = w.now.ms;
    let shorts = 0;
    while (!has((await pc.beat()).body)) {
      if (pc.isShort()) shorts += 1;
      expect(w.now.ms - from).toBeLessThan(60_000);
    }
    expect(w.now.ms - from).toBeLessThanOrEqual(60_000);
    expect(shorts).toBeGreaterThan(0);
  });

  it("捌く期限が過ぎた依頼があれば、60 秒を待たずに全部を読む", async () => {
    const w = world();
    const pc = await pcOf(w, { on: true });
    await pc.quiet();
    w.table.seed("local", { ...pc.mark(), next_triage_due_at: isoOf(w.now.ms + BEAT_MS + 1) } as never);
    await pc.beat();
    expect(pc.isShort()).toBe(true);
    await pc.beat();
    expect(pc.isShort()).toBe(false);
  });

  it("見ていない間の 60 秒ごとの回は、いつも全部を読む", async () => {
    const pc = await pcOf(world(), { on: true });
    await pc.quiet();
    for (let n = 0; n < 3; n += 1) {
      await pc.beat({}, 60_000);
      expect(pc.isShort()).toBe(false);
    }
  });
});

describe("PC の操作の途中", () => {
  const stop = { kind: "rest", generation: 3, stopped_at: isoOf(NOW), from: "front", sessions: [], phase: "stopped", left: [] };
  const withoutToken = ({ token: _token, ...body }: Record<string, unknown>) => body;

  it.each([
    ["一時停止", { paused: true }],
    ["休ませている", { stop }],
    ["停止の指示を受けた知らせ", { stop_taken: uuid(0x99) }],
  ])("%sの回は、前と同じ報告を続けても、全部を読む道だけのときと同じ応答を返す", async (_name, over) => {
    const [short, full] = await Promise.all([true, false].map(async (on) => pcOf(world(), { on })));
    const last = [];
    for (const pc of [short!, full!]) {
      await pc.quiet();
      for (let n = 0; n < 3; n += 1) {
        const { body } = await pc.beat(over);
        expect(pc.isShort()).toBe(false);
        if (n === 2) last.push(withoutToken(body));
      }
      // 途中でなくなったことも、次の回が書く
      await pc.beat();
      expect(pc.isShort()).toBe(false);
    }
    // トグルの値だけが違う
    const [a, b] = last.map(({ feature_flags: _flags, ...body }) => body);
    expect(a).toEqual(b);
  });

  it("切り離しの途中の PC の回は、どれも全部を読み、切り離しの指示を渡し続ける", async () => {
    const w = world();
    const pc = await pcOf(w, { on: true });
    await pc.quiet();
    expect(await w.call(ME, "machine_detaches.create", { machine_id: MCH, removal_kind: "no_longer_used", connected: { step: "start" } })).toMatchObject({ ok: true });
    for (let n = 0; n < 4; n += 1) {
      expect((await pc.beat()).body["detach_wanted"]).toBeDefined();
      expect(pc.isShort()).toBe(false);
    }
  });

  // 現状固定（#3816）。失敗した切り離しは指示を渡さないが、行に残る間は短い道に戻らない
  it("失敗した切り離しが残る PC の回は、渡す指示が無くても、どれも全部を読む", async () => {
    const w = world();
    const pc = await pcOf(w, { on: true });
    await pc.quiet();
    expect(await w.call(ME, "machine_detaches.create", { machine_id: MCH, removal_kind: "no_longer_used", connected: { step: "start" } })).toMatchObject({ ok: true });
    const { detach_id } = (await pc.beat()).body["detach_wanted"] as { detach_id: string };
    expect((await pc.request("detach_changes/update", { detach_id, phase: "failed", problem: "docker_unavailable" })).body["result"]).toBe("recorded");
    for (let n = 0; n < 4; n += 1) {
      expect((await pc.beat()).body["detach_wanted"]).toBeUndefined();
      expect(pc.isShort()).toBe(false);
    }
  });

  // 現状固定（#3816）
  it("応答に載せる値を読めなかった回の次は、同じ報告でも全部を読み、読めたら短い道に戻る", async () => {
    const w = world();
    const pc = await pcOf(w, { on: true });
    pc.flag("guide.beginner_mode", true);
    await pc.quiet();
    const { get } = w.db;
    const broken = vi.spyOn(w.db, "get").mockImplementation(async (table, key, ...rest) => {
      if (table === "users" && (key as { sk?: string }).sk === "USER") throw new Error("読めない");
      return get(table, key, ...rest);
    });
    expect((await pc.beat({}, 60_000)).body["guide_mode"]).toBeUndefined();
    broken.mockRestore();
    expect((await pc.beat()).body["guide_mode"]).toBeDefined();
    expect(pc.isShort()).toBe(false);
    await pc.beat();
    expect(pc.isShort()).toBe(true);
  });
});

describe("フィーチャートグル change_marks", () => {
  it("だれも切り替えていなければ On で、報告も asks も変わらない回は短い道で終わる", async () => {
    expect(FEATURE_FLAGS.change_marks.defaultValue).toBe(true);
    const w = world();
    session(w);
    const pc = await pcOf(w, { report: running(SES) });
    await pc.quiet();
    expect(pc.isShort()).toBe(true);
  });

  it("Off の間は、報告も asks も変わらない回でも全部を読む", async () => {
    const w = world();
    session(w);
    const pc = await pcOf(w, { on: false, report: running(SES) });
    for (let n = 0; n < 5; n += 1) {
      await pc.beat();
      expect(pc.isShort()).toBe(false);
      expect(pc.read().kinds["local INPUT"]).toBeDefined();
    }
    expect(pc.mark()).not.toHaveProperty("settled_beat");
  });

  it("Off にすると、前に置いた控えを消し、On に戻した最初の回も全部を読む", async () => {
    const pc = await pcOf(world(), { on: true });
    await pc.quiet();
    pc.flag("change_marks", false);
    while (pc.isShort()) await pc.beat();
    await pc.beat({}, 60_000);
    expect(pc.mark()).not.toHaveProperty("settled_beat");
    pc.flag("change_marks", true);
    await pc.beat();
    expect(pc.isShort()).toBe(false);
  });
});

describe("要求の守りと応答の形", () => {
  const talk = (kind: "working" | "waiting", at = NOW) => ({ container_id: SES, session_id: "organizer-1", name: "acme", role: "organizer", started_at: isoOf(NOW), state: { kind, at: isoOf(at) } });
  const setup = async () => {
    const w = world();
    session(w);
    const pc = await pcOf(w, { on: true, report: { ...running(SES), sessions: [talk("working")] } });
    await pc.quiet();
    return { w, pc };
  };
  const saved = (w: World) => w.table.rows("local").find((row) => row["pk"] === `MACHINE#${MCH}` && row["sk"] === `SESSION#${SES}#organizer-1`)!["state"] as { kind: string; at: string };
  /** 短い道の回と、報告を書く道の回 */
  const PATHS = [["短い道", () => ({})], ["報告を書く道", () => ({ sessions: [talk("waiting")] })]] as const;

  it.each(PATHS)("%sでも、token を替えて次の要求から使え、応答は同じ形で、間隔は変わらない", async (name, over) => {
    const { pc } = await setup();
    const before = pc.used();
    const { status, body } = await pc.beat(over());
    expect([status, pc.isShort()]).toEqual([200, name === "短い道"]);
    expect(pc.read().kinds["local INPUT"]).toBeUndefined();
    expect(heartbeatResponse.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({ request_interval_seconds: 2, concurrency: { container: null, machine: null }, guide_mode: expect.any(String), socket_url: expect.any(String) });
    expect((body["feature_flags"] as unknown[]).length).toBe(FEATURE_FLAG_NAMES.length);
    expect([pc.used().token === before.token, pc.used().nonce === before.nonce]).toEqual([false, false]);
    expect((await pc.beat(over())).status).toBe(200);
    // 退いた token は、盗まれた疑いとして断る
    expect((await pc.beat(over(), BEAT_MS, { token: before.token })).status).toBe(401);
  });

  it.each(PATHS)("%sに入る報告でも、署名の無い要求と、使った署名の使い回しを断る", async (_name, over) => {
    const { pc } = await setup();
    const jti = nextJti();
    expect((await pc.beat(over(), BEAT_MS, { jti })).status).toBe(200);
    expect((await pc.beat(over(), BEAT_MS, { jti })).status).toBe(401);
    expect((await pc.beat(over(), BEAT_MS, { proof: false })).status).toBe(401);
  });

  it.each(PATHS)("%sの応答にも、nd ランタイムが検証できる署名を付ける", async (name, over) => {
    const api = await makeInstallation(createClock(() => NOW));
    const w = world();
    session(w);
    const pc = await pcOf(w, { on: true, report: { ...running(SES), sessions: [talk("working")] }, signResponse: api.sign });
    await pc.quiet();
    const { response, requestNonce } = await pc.beat(over());
    expect(pc.isShort()).toBe(name === "短い道");
    const headers = new Headers(response.headers);
    const given = { url: `${API_URL}${HEARTBEAT_PATH}`, status: response.statusCode, body: new TextEncoder().encode(response.body), header: (header: string) => headers.get(header) };
    expect(await verifyResponse({ ...given, requestNonce }, { key: api.key }, NOW)).toMatchObject({ ok: true });
    expect(await verifyResponse({ ...given, requestNonce: "other" }, { key: api.key }, NOW)).toMatchObject({ ok: false });
  });

  it("短い道でも、最後のハートビートの時刻と置き場を見た時刻が進み、PC の登録を外した後の要求は断る", async () => {
    const w = world();
    const placeAt = (ms: number) => ({ places: [{ container_id: "dev-0", container_name: "acme", state: "running", last_seen_at: isoOf(ms) }] });
    const pc = await pcOf(w, { on: true });
    for (let n = 0; n < 4; n += 1) await pc.beat(placeAt(w.now.ms));
    const at = isoOf(w.now.ms + BEAT_MS);
    await pc.beat(placeAt(w.now.ms + BEAT_MS));
    expect(pc.isShort()).toBe(true);
    expect(pc.pulse()).toMatchObject({ last_heartbeat_at: at, places_seen_at: at });
    expect(pc.mark()["last_heartbeat_at"]).toBe(at);
    w.table.seed("local", writeRow(machineCountCodec, { ...base, user_id: OWNER, active: 1 }));
    expect(await w.call(ME, "machines.delete", { machine_id: MCH, removal_kind: "no_longer_used" })).toMatchObject({ ok: true });
    expect((await pc.beat(placeAt(w.now.ms))).status).toBe(401);
  });

  it("会話の状態を確かめた時刻だけが進む回は短い道で終え、保存した時刻はフロントが今とみなす 180 秒より古くならない", async () => {
    const { w, pc } = await setup();
    let shorts = 0;
    for (let n = 0; n < 100; n += 1) {
      const at = w.now.ms + BEAT_MS;
      await pc.beat({ sessions: [talk("working", at)] });
      if (pc.isShort()) shorts += 1;
      expect(at - Date.parse(saved(w).at)).toBeLessThan(180_000);
    }
    expect(shorts).toBeGreaterThan(90);
  }, 30_000);

  it("セッションのコンテナの残りの数だけが変わった回も、その回に書かれ、同じ数の間は短い道に戻る（#3932）", async () => {
    const w = world();
    session(w);
    const pc = await pcOf(w, { on: true, report: running(SES) });
    await pc.quiet();
    const remaining = () => w.table.row("local", machineKeyOf())?.["session_containers_remaining"];
    expect(remaining()).toBeUndefined();
    const over = { session_containers_remaining: 3 };
    await pc.beat(over);
    expect([pc.isShort(), remaining()]).toEqual([false, 3]);
    await pc.quiet(over);
  });

  it("変わった報告は、報告を書く道でその回に書かれる", async () => {
    const { w, pc } = await setup();
    await pc.beat({ sessions: [talk("waiting")] });
    expect(saved(w)).toMatchObject({ kind: "waiting" });
    await pc.beat({ sessions: [talk("waiting")] });
    expect(pc.isShort()).toBe(true);
  });
});

describe("読む量", () => {
  /** read-units.test.ts のハートビートと同じ、検証環境の実測に近いデータ */
  const busy = async (on: boolean) => {
    const w = world();
    expect([HARNESS_MCH, HARNESS_OWNER]).toEqual([MCH, OWNER]);
    seedSessions(w.table, { machine_id: MCH, now: NOW, incarnation: INC }, 22, 0);
    const live = Array.from({ length: RUNNING }, (_, n) => realSes(n));
    const talks = (kind: string) => live.map((container_id) => ({ container_id, session_id: "talk-0", name: "acme", role: "organizer", started_at: isoOf(NOW - DAY), state: { kind, at: isoOf(NOW) } }));
    seedInputs(w, 110, 110);
    const pc = await pcOf(w, { on, report: { ...running(...live), sessions: talks("working") } });
    return { pc, changed: { sessions: talks("waiting") } };
  };

  it("変わっていない回と、報告だけが変わった回は、全部を読む道より少ない", async () => {
    const [short, full] = [await busy(true), await busy(false)];
    await short.pc.quiet();
    await full.pc.quiet();
    const units = async ({ pc, changed }: typeof short) => {
      await pc.beat();
      const same = pc.read().units;
      await pc.beat(changed);
      return [same, pc.read().units];
    };
    const [[same, report], [fullSame, fullReport]] = [await units(short), await units(full)] as [[number, number], [number, number]];
    // 直す前のコードをこのデータで数えると、どの回も 209.5 単位（#3578）
    expect({ same, report, fullSame, fullReport }).toEqual({ same: 4.5, report: 60, fullSame: 133.5, fullReport: 133.5 });
  }, 30_000);

  it("60 秒ごとの全部の読みは、渡すものが無い間、配達の済んだ入力の行を読まない", async () => {
    const { pc } = await busy(true);
    await pc.quiet();
    const inputsRead: boolean[] = [];
    for (let n = 0; n < 60; n += 1) {
      await pc.beat();
      if (!pc.isShort()) inputsRead.push(pc.read().kinds["local INPUT"] !== undefined);
    }
    expect(inputsRead.length).toBeGreaterThanOrEqual(2);
    expect(inputsRead).not.toContain(true);
  }, 30_000);

  it.each([true, false])("トグルが %s でも、短い道でない回は、セッションのコンテナの行を 1 度だけ読む", async (on) => {
    const { pc, changed } = await busy(on);
    await pc.beat({ ...changed, ...running(...Array.from({ length: RUNNING - 1 }, (_, n) => realSes(n))) });
    // 1 本が止まっていたので、行を書いた後の段も、書いた後の値を使う
    expect(pc.container(realSes(RUNNING - 1))["state"]).not.toBe("running");
    const stored = pc.container(realSes(0));
    expect(stored["state"]).toBe("running");
    expect(pc.read().kinds["local CONTAINER"]?.rows).toBe(30);
  }, 30_000);
});

