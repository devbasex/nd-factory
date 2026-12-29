import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { MissionToken, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { sealCode } from "@nd-factory/core/sealed-code";
import { afterEach, describe, expect, it } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import { REFRESH_BEFORE_MS, REFUSED_RETRY_MS, RETRY_MS } from "../src/session-cloud-tokens.ts";
import { createMissionTokenKeeper } from "../src/session-mission-tokens.ts";
import type { RuntimeState } from "../src/state.ts";
import { type Harness, readRunState, START_MS } from "./fixtures/run-harness.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";
import { MACHINE_ID } from "./support.ts";

// ミッションの証明の受け取りと差し替え（docs/nd-factory/detail/mission-tokens.md）

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const TEAM = "team_01890a5d-ac96-774b-bcce-0000000000b1";
const HOUR = 3_600_000;
const tokenOf = (n: number) => `ndfs_usr_01890a5d-ac96-774b-bcce-0000000000e1.${SES}.${String(n).padStart(43, "x")}`;
const issuedAt = (ms: number, n: number): MissionToken => ({ token: tokenOf(n), expires_at: new Date(ms + HOUR).toISOString() });

describe("受け取りと差し替え", () => {
  function setup(restored: readonly string[] = []) {
    const t = { at: Date.parse("2026-12-25T00:00:00.000Z"), generation: 1 as number | null, placeable: true, asked: [] as number[], placed: [] as (string | null)[] };
    const keeper = createMissionTokenKeeper(
      {
        now: () => t.at,
        onDue: () => undefined,
        generationOf: () => t.generation,
        place: async (_id, token) => {
          if (t.placeable) t.placed.push(token);
          return t.placeable;
        },
      },
      restored,
    );
    const answer = (sealed: (key: string) => Promise<{ sealed: Awaited<ReturnType<typeof sealCode>> | null } | null>) =>
      keeper.exchange(async (request) => {
        t.asked.push(request.generation);
        return await sealed(request.public_key);
      });
    const issue = (n: number, during: () => Promise<void> = async () => undefined) =>
      answer(async (key) => {
        await during();
        return { sealed: await sealCode(key, JSON.stringify(issuedAt(t.at, n)), "mission-token") };
      });
    /** 今から `ms` の直前までは頼まず、`ms` で頼む */
    const expectDueAfter = (ms: number) => {
      t.at += ms - 1;
      expect(keeper.due()).toBe(false);
      t.at += 1;
      expect(keeper.due()).toBe(true);
    };
    return { t, keeper, issue, refuse: () => answer(async () => ({ sealed: null })), unreachable: () => answer(async () => null), expectDueAfter };
  }

  it("動いているミッションのセッションの分を受け取り、1 時間の期限の 15 分前に、今の世代で差し替える", async () => {
    const { t, keeper, issue, expectDueAfter } = setup();
    expect(keeper.due()).toBe(false);
    keeper.follow([SES]);
    await issue(1);
    t.generation = 2;
    expectDueAfter(HOUR - REFRESH_BEFORE_MS);
    await issue(2);
    expect([t.placed, t.asked]).toEqual([[tokenOf(1), tokenOf(2)], [1, 2]]);
    expect(keeper.due()).toBe(false);
  });

  it("送れなければ 1 分後、発行されないか置けないか世代が分からなければ 5 分後に頼み直す", async () => {
    const { t, keeper, issue, refuse, unreachable, expectDueAfter } = setup();
    keeper.follow([SES]);
    await unreachable();
    expectDueAfter(RETRY_MS);
    await refuse();
    expectDueAfter(REFUSED_RETRY_MS);
    t.placeable = false;
    await issue(1);
    expectDueAfter(REFUSED_RETRY_MS);
    t.generation = null;
    await issue(1);
    expect([t.asked.length, t.placed]).toEqual([3, []]);
    expectDueAfter(REFUSED_RETRY_MS);
  });

  it("止めるか始める途中は、証明を消して、始めたと知らせるまで頼まない", async () => {
    const { t, keeper, issue } = setup();
    keeper.follow([SES]);
    await issue(1);
    await keeper.hold(SES);
    keeper.follow([SES]);
    expect([keeper.due(), keeper.sessions(), t.placed]).toEqual([false, [], [tokenOf(1), null]]);
    keeper.release(SES);
    keeper.follow([SES]);
    expect(keeper.due()).toBe(true);
  });

  it("受け取りを待っている間に止めたら、届いた証明を置かない", async () => {
    const { t, keeper, issue } = setup();
    keeper.follow([SES]);
    await issue(1, async () => await keeper.hold(SES));
    expect(t.placed).toEqual([null]);
  });

  it("動いていないセッションは頼むのをやめ、すべてやめると、前の起動で置いた分も消す", async () => {
    const { t, keeper } = setup([SES]);
    expect(keeper.due()).toBe(true);
    expect(await keeper.clear()).toEqual([]);
    expect([keeper.due(), t.placed]).toEqual([false, [null]]);
    keeper.follow([SES]);
    keeper.follow([]);
    expect(keeper.due()).toBe(false);
    keeper.follow([SES]);
    t.placeable = false;
    expect(await keeper.clear()).toEqual([SES]);
  });
});

describe("コンテナの置き場（session.sh の mission-token）", () => {
  let root = "";
  afterEach(async () => await rm(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
  const run = (how: string, given?: object) =>
    new Promise((resolve) => {
      const child = execFile("bash", [script, "mission-token", how], { env: { PATH: process.env["PATH"] ?? "", ND_SECRETS: root } }, (error) => resolve(error === null ? 0 : error.code));
      child.stdin?.on("error", () => undefined); // 入力を読まずに終わった子の EPIPE は終了コードで見る
      child.stdin?.end(given === undefined ? "" : JSON.stringify(given));
    });

  it("curl が読むヘッダと、差し替えても変わらない MCP の登録の形を、持ち主だけが読めるように書く。証明が空なら呼び方だけを残し、消すと何も残らない", async () => {
    root = await mkdtemp(join(tmpdir(), "nd-mission-token-"));
    const dir = join(root, "mission");
    const read = async (name: string) => await readFile(join(dir, name), "utf8");
    const api = "https://api.example.com";
    expect(await run("write", { api, token: tokenOf(1) })).toBe(0);
    const registered = await read("mcp.json");
    const { headersHelper, ...server } = (JSON.parse(registered) as { mcpServers: { "nd-factory": { headersHelper: string } } }).mcpServers["nd-factory"];
    expect(server).toEqual({ type: "http", url: `${api}/mcp` });
    const helped = () => new Promise<string>((resolve) => void execFile("sh", ["-c", headersHelper], (_error, stdout) => resolve(stdout)));
    expect(JSON.parse(await helped())).toEqual({ Authorization: `Bearer ${tokenOf(1)}` });
    expect([await read("header"), (await stat(join(dir, "header"))).mode & 0o777]).toEqual([`Authorization: Bearer ${tokenOf(1)}\n`, 0o600]);

    expect(await run("write", { api, token: tokenOf(2) })).toBe(0);
    expect([await read("header"), JSON.parse(await helped()), await read("mcp.json")]).toEqual([`Authorization: Bearer ${tokenOf(2)}\n`, { Authorization: `Bearer ${tokenOf(2)}` }, registered]);

    expect(await run("write", { api, token: "" })).toBe(0);
    expect((await readdir(dir)).sort()).toEqual(["api", "mcp.json"]);
    expect(await run("remove")).toBe(0);
    expect(await readdir(root)).toEqual([]);
  });
});

/** `run` を通すテストは、負荷の高い所で既定の 5 秒に収まらない */
const RUN_TIMEOUT_MS = 30_000;

describe("runCommand: ミッションの証明", { timeout: RUN_TIMEOUT_MS }, () => {
  /** 途中を見ない区間で、時計を 1 歩に進める長さ（スリープとみなされない長さ） */
  const STRIDE = 170_000;
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  /** ミッションのセッションが 1 つ動いている。置き場へ書いた手順を控える */
  async function running(on: boolean, state: Partial<RuntimeState> = {}) {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID, session_generations: [{ session_id: SES, generation: 3 }], ...state } });
    const { server, clock, dir } = h;
    const calls: { how: string | undefined; token: string | undefined }[] = [];
    let alive = true;
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    const labels = { "dev.nd-factory.session": SES, "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session" };
    const docker: CommandRunner = async (args, opts) => {
      if (args[0] === "version") return ok("29.0.0");
      if (args[0] === "ps") return ok(!alive ? "" : args.some((arg) => arg.includes("consult-branch")) ? `${SES} mission/${SES}` : `${SES} running`);
      if (args.includes("mission-token") || args.includes("connector")) {
        calls.push({ how: args.at(-1), token: args.at(-1) === "write" ? (JSON.parse(String(opts?.input)) as { token: string }).token : undefined });
        return ok("");
      }
      if (args[0] === "stop") alive = false;
      // 決めた操作が、止める相手を確かめる
      if (args[1] === "inspect" && args.includes("--format")) return ok(`${args.at(-1)} ${MACHINE_ID} ${args.at(-1)?.endsWith("-docker") === true ? "docker" : "session"}`);
      if (args[0] === "inspect" || args[1] === "inspect") return alive ? ok(JSON.stringify([{ State: { Running: true }, Config: { Labels: labels } }])) : { code: 1, stdout: "", stderr: "No such container" };
      return ok("");
    };
    server.featureFlags = [{ name: "mission_token", on }];
    server.enabledTeams = [TEAM];
    server.missionToken = issuedAt(clock.now(), 1);
    h.start({ sessionDocker: docker, editorExec: async () => ({ stream: new PassThrough(), kill: () => undefined }), collector: createCollectorContext(docker, {}, join(dir, "nd-runtime.mjs")) });
    return { h, server, calls, issueNext: (n: number) => (server.missionToken = issuedAt(clock.now(), n)) };
  }

  it("トグルを入れている間だけ受け取り、期限の 15 分前に差し替え、切ると頼むのをやめて消す。証明を状態ディレクトリに残さない", async () => {
    const { h, server, calls, issueNext } = await running(true);
    await h.runUntil(() => calls.length === 1);
    expect([server.missionTokenRequests, calls]).toEqual([[{ session_id: SES, generation: 3 }], [{ how: "write", token: tokenOf(1) }]]);
    await h.runFor(40 * 60_000, STRIDE);
    expect(server.missionTokenRequests).toHaveLength(1);
    issueNext(2);
    await h.runFor(10 * 60_000, 30_000);
    expect(calls.map(({ token }) => token)).toEqual([tokenOf(1), tokenOf(2)]);
    for (const name of await readdir(h.dir, { recursive: true })) expect(await readFile(join(h.dir, name), "utf8").catch(() => ""), name).not.toContain("ndfs_");

    server.featureFlags = [{ name: "mission_token", on: false }];
    await h.runFor(HOUR, STRIDE);
    expect([server.missionTokenRequests.length, calls.at(-1), calls.length]).toEqual([2, { how: "remove", token: undefined }, 3]);
    expect(server.invalid).toBe(0);
  });

  it("トグルを切っている間は、頼まず、コンテナにも何も置かない", async () => {
    const { h, server, calls } = await running(false);
    await h.runFor(HOUR, STRIDE);
    expect([server.missionTokenRequests, calls]).toEqual([[], []]);
  });

  it("止める指示を受けたら、証明を消し、その後は頼まない", async () => {
    const { h, server, calls } = await running(true);
    await h.runUntil(() => calls.length === 1);
    server.sessionInstructions = [{ session_id: SES, generation: 4, kind: "stop", repository: "acme/ndf-home", branch: null, confirmed: null, team_id: TEAM }];
    await h.runUntil(() => server.sessionReports.some((report: SessionReport) => report.kind === "stopped"));
    server.sessionInstructions = [];
    await h.runFor(HOUR, STRIDE);
    expect([server.missionTokenRequests.length, calls.map(({ how }) => how)]).toEqual([1, ["write", "remove"]]);
  });

  it("現状固定（#3377）: 頼んでいる相手を状態ディレクトリに残し、トグルを切って起動し直すと、前の起動で置いたミッションとコネクタの証明を消す", async () => {
    const { h, calls } = await running(true);
    await h.runUntil(() => calls.length === 1);
    await h.runFor(HOUR / 4, 60_000);
    expect((await readRunState(h.dir)).mission_token_sessions).toEqual([SES]);
    await h.cleanup();

    const again = await running(false, { mission_token_sessions: [SES], connector_proof_sessions: [SES] });
    await again.h.runUntil(() => again.calls.length === 2);
    expect(again.calls.map(({ how }) => how)).toEqual(["remove", "remove"]);
    await again.h.runFor(HOUR / 4, 60_000);
    expect(await readRunState(again.h.dir)).toMatchObject({ mission_token_sessions: [], connector_proof_sessions: [] });
    expect(again.server.missionTokenRequests).toEqual([]);
  });

  it("現状固定（#3377）: 起動し直しても、残した相手のクラウドの証明を今の世代で頼み、新しい期限を状態ディレクトリに残す", async () => {
    const { h, server } = await running(false, { cloud_tokens: [{ session_id: SES, generation: 3, expires_at_ms: START_MS + 60_000 }] });
    const expires_at = new Date(START_MS + 2 * HOUR).toISOString();
    server.cloudTokens = { expires_at, aws: { token: "acme-cloud-token-1", role_arn: "arn:aws:iam::123456789012:role/acme-deploy", session_name: SES } };
    await h.runUntil(() => server.cloudTokenRequests.length === 1);
    expect(server.cloudTokenRequests).toEqual([{ session_id: SES, generation: 3 }]);
    await h.runFor(1_000);
    expect((await readRunState(h.dir)).cloud_tokens).toEqual([{ session_id: SES, generation: 3, expires_at_ms: Date.parse(expires_at) }]);
  });
});
