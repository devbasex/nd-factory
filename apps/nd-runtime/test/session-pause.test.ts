import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CloudTokens, SessionPluginsOf } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import type { SessionManager } from "../src/session-containers.ts";
import { guardDocker } from "../src/storage-recovery.ts";
import { bad, fakeDocker, type FakeDocker, NAMES, ok, SES } from "./fixtures/fake-docker.ts";
import type { Harness } from "./fixtures/run-harness.ts";
import { instruction, manager, process, TEAM } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";
import { MACHINE_ID } from "./support.ts";

// 一時停止と再開の指示・一時停止からの停止と削除（docs/nd-factory/session-pause.md の「止める順と戻す順」）と、
// 一時停止中のセッションを触らないこと（「一時停止の間に止めるもの」）。偽の Docker のコンテナを凍らせて確かめる

useSessionRoot();

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const settle = async () => await new Promise((resolve) => setTimeout(resolve, 20));
/** コンテナとサイドカーを凍らせるか戻す */
const freeze = (docker: FakeDocker, paused: boolean): void => {
  for (const name of [NAMES.container, NAMES.sidecar]) {
    const found = docker.containers.get(name);
    if (found !== undefined) found.paused = paused;
  }
};
const execs = (docker: FakeDocker) => docker.calls.filter((c) => c[0] === "exec");
const DOCUMENTS: Parameters<SessionManager["placeDocuments"]>[0] = [{ session_id: SES, place: { web_origin: "https://nd.example.com", team_id: TEAM, project_id: "prj_01890a5d-ac96-774b-bcce-0000000000b1", github_repo: null } }];
const NUMBERS: Parameters<SessionManager["placeSessionNumbers"]>[0] = [{ session_id: SES, numbers: { short_id: 1, sessions: [] } }];
const PROJECTS = [{ session_id: SES, project: { repositories: [] } }] as unknown as Parameters<SessionManager["placeSessionProjects"]>[0];
const PLUGINS: SessionPluginsOf[] = [{ session_id: SES, plugins: [] }];

/** ハートビートごとの見回りを 1 回行う */
const patrol = async (m: SessionManager): Promise<void> => {
  const sessions = (await m.state()).sessions ?? [];
  m.refreshHooks(sessions);
  m.keepButlers(sessions);
  m.placeDocuments(DOCUMENTS, sessions);
  m.placeSessionNumbers(NUMBERS, sessions);
  m.placeSessionProjects(PROJECTS, sessions);
  m.placeSessionPlugins(PLUGINS, sessions);
  m.giveSecrets([{ session_id: SES, generation: 1, revision: 1 }], sessions);
  await m.checkSidecars();
  await m.idle();
  await settle();
};
const setup = async (over: object = {}) => {
  const docker = fakeDocker();
  const problems: string[] = [];
  const m = manager(docker, { onProblem: (reason: string) => problems.push(reason), usesPlugins: () => true, receiveGivenSecrets: async () => ({ secrets: [], revision: 1 }), ...over });
  await process(m, instruction());
  return { docker, problems, m };
};

const PAUSE = instruction({ generation: 2, kind: "pause" });
const UNPAUSE = instruction({ generation: 3, kind: "unpause" });

describe("セッションの管理", () => {
  it("一時停止は paused と読み、動いているとも止まっているとも読まない。戻すと running に戻る", async () => {
    const { docker, m } = await setup();
    freeze(docker, true);
    expect((await m.state()).sessions).toEqual([{ session_id: SES, state: "paused" }]);
    expect(await m.isPaused(SES)).toBe(true);
    expect(await process(m, instruction({ generation: 2, kind: "run", issue: 12 }))).toEqual([expect.objectContaining({ kind: "failed", problem: expect.objectContaining({ code: "run_not_started" }) as unknown })]);
    freeze(docker, false);
    expect((await m.state()).sessions).toEqual([{ session_id: SES, state: "running" }]);
    expect(await m.isPaused(SES)).toBe(false);
  });

  it("一時停止の指示から再開の指示までの間は docker exec を打たず、置いたものと待機の印を忘れない。戻すと見回りが戻り、置き直さない", async () => {
    const { docker, m, problems } = await setup();
    const AT = "2026-12-21T01:00:00.000Z";
    docker.scripts["butler"] = ok(`standby_at: ${AT}\n`);
    await patrol(m);
    await patrol(m);
    problems.length = 0;
    const usual = execs(docker).length;
    await patrol(m);
    const each = execs(docker).slice(usual);
    expect(each.length).toBeGreaterThan(0);

    expect((await process(m, PAUSE)).at(-1)).toMatchObject({ kind: "paused" });
    const before = execs(docker).length;
    await patrol(m);
    await patrol(m);
    // 人が答えても、戻すまで待機から戻す手順を打たない
    m.wake(SES);
    await settle();
    expect(execs(docker)).toHaveLength(before);
    expect((await m.state()).sessions).toEqual([{ session_id: SES, state: "paused", standby_at: AT }]);

    expect((await process(m, UNPAUSE)).at(-1)).toMatchObject({ kind: "running" });
    await patrol(m);
    const resumed = execs(docker).slice(before);
    expect(resumed.some((c) => c.at(-1) === "wake")).toBe(true);
    // 待機から戻す手順のほかは、ふだんの 1 回と同じで、入れ替えと配置をやり直さない
    expect(resumed.filter((c) => c.at(-1) !== "wake")).toEqual(each.filter((c) => c.at(-1) !== "butler"));
    expect(problems).toEqual([]);
  });

  it("一覧を読んだ後に凍って docker exec が失敗しても、不具合として知らせない。戻すと試し直す", async () => {
    const { docker, m, problems } = await setup();
    problems.length = 0;
    const listed = [{ session_id: SES, state: "running" as const }];
    freeze(docker, true);
    for (let i = 0; i < 4; i += 1) {
      m.refreshHooks(listed);
      m.keepButlers(listed);
      m.placeDocuments(DOCUMENTS, listed);
      m.placeSessionNumbers(NUMBERS, listed);
      m.placeSessionProjects(PROJECTS, listed);
      m.placeSessionPlugins(PLUGINS, listed);
      m.giveSecrets([{ session_id: SES, generation: 1, revision: 1 }], listed);
      if (i === 0) m.standby(SES);
      await m.idle();
      await settle();
    }
    expect(problems).toEqual([]);
    freeze(docker, false);
    const before = execs(docker).length;
    await patrol(m);
    expect(execs(docker).length).toBeGreaterThan(before);
    await vi.waitFor(() => expect(m.reports().some((r) => r.kind === "secrets_placed")).toBe(true));
  });

  it("凍っていないときの失敗は、今までどおり知らせる", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    const failing: CommandRunner = async (args, opts) => (args[0] === "exec" ? bad(1, "") : await docker.runner(args, opts));
    const m = manager(docker, { docker: failing, onProblem: (reason: string) => problems.push(reason) });
    m.refreshHooks([{ session_id: SES, state: "running" }]);
    await vi.waitFor(() => expect(problems).toContain("session_hook_not_refreshed"));
  });
});

const failed = (generation: number, code: string) => expect.objectContaining({ kind: "failed", generation, problem: expect.objectContaining({ code }) as unknown }) as unknown;
/** 凍っているか。サイドカーが無ければ undefined */
const frozen = (docker: FakeDocker) => [NAMES.container, NAMES.sidecar].map((name) => { const found = docker.containers.get(name); return found && found.paused === true; });

/** 指示を打つ前からの、凍らせる・戻す・支度・止める・消すの順。`docker` の失敗は `refuses` で起こす */
const setupPause = async ({ sidecar = true, refuses = () => false, ...over }: { sidecar?: boolean; refuses?: (command: string) => boolean } & Record<string, unknown> = {}) => {
  const docker = fakeDocker();
  if (sidecar) docker.scripts["clone"] = ok("docker: yes\n");
  const orders: string[] = [];
  const runner: CommandRunner = async (args, opts) => {
    const part = Object.entries({ session: NAMES.container, sidecar: NAMES.sidecar }).find(([, name]) => name === args.at(-1))?.[0];
    const command = args[0] === "exec" && args.includes("stop") ? `prepare${args.includes("force") ? " force" : ""}` : `${args[0]} ${part}`;
    if (/^(?:pause|unpause|stop|rm|prepare)/.test(command) && (part !== undefined || command.startsWith("prepare"))) orders.push(command);
    return refuses(command) ? bad(1, "Error response from daemon") : await docker.runner(args, opts);
  };
  const allowed = { value: true };
  const m = manager(docker, { docker: guardDocker(runner, () => allowed.value), ...over });
  await process(m, instruction());
  orders.length = 0;
  return { docker, m, orders, allowed };
};

describe("一時停止と再開の指示（#3217）", () => {
  it("コンテナ、サイドカーの順に凍らせ、サイドカー、コンテナの順に戻す。状態は paused から running に戻る", async () => {
    const { docker, m, orders } = await setupPause();
    expect(await process(m, PAUSE)).toEqual([{ session_id: SES, generation: 2, kind: "paused" }]);
    expect(frozen(docker)).toEqual([true, true]);
    expect((await m.state()).sessions).toEqual([{ session_id: SES, state: "paused" }]);
    expect(await process(m, UNPAUSE)).toEqual([{ session_id: SES, generation: 3, kind: "running" }]);
    expect(frozen(docker)).toEqual([false, false]);
    expect((await m.state()).sessions).toEqual([{ session_id: SES, state: "running" }]);
    expect(orders).toEqual(["pause session", "pause sidecar", "unpause sidecar", "unpause session"]);
  });

  it("サイドカーの無いセッションでは、コンテナだけを凍らせて戻す", async () => {
    const { m, orders } = await setupPause({ sidecar: false });
    expect(await process(m, PAUSE)).toMatchObject([{ kind: "paused" }]);
    expect(await process(m, UNPAUSE)).toMatchObject([{ kind: "running" }]);
    expect(orders).toEqual(["pause session", "unpause session"]);
  });

  it("同じ指示をもう一度受けても、済んだ所は打たずに終える（途中で nd ランタイムが起き直した）", async () => {
    const { docker, m, orders } = await setupPause();
    (docker.containers.get(NAMES.container) as { paused?: boolean }).paused = true;
    expect(await process(m, PAUSE)).toMatchObject([{ kind: "paused" }]);
    expect(await process(m, { ...PAUSE, generation: 4 })).toMatchObject([{ kind: "paused" }]);
    expect(orders).toEqual(["pause sidecar"]);
  });

  it.each([
    { name: "一時停止でサイドカーを凍らせられなければ、コンテナを戻して pause_failed", refused: ["pause sidecar"], start: false, at: PAUSE, code: "pause_failed", after: [false, false] },
    { name: "一時停止でコンテナを凍らせられなければ、サイドカーに触れず pause_failed", refused: ["pause session"], start: false, at: PAUSE, code: "pause_failed", after: [false, false] },
    { name: "一時停止を元へ戻せなければ pause_partial", refused: ["pause sidecar", "unpause session"], start: false, at: PAUSE, code: "pause_partial", after: [true, false] },
    { name: "再開でコンテナを戻せなければ、サイドカーを凍らせ直して unpause_failed", refused: ["unpause session"], start: true, at: UNPAUSE, code: "unpause_failed", after: [true, true] },
    { name: "再開を元へ戻せなければ pause_partial", refused: ["unpause session", "pause sidecar"], start: true, at: UNPAUSE, code: "pause_partial", after: [true, false] },
  ])("$name を知らせる", async ({ refused, start, at, code, after }) => {
    let on = false;
    const { docker, m } = await setupPause({ refuses: (command) => on && refused.includes(command) });
    freeze(docker, start);
    on = true;
    expect(await process(m, at)).toEqual([failed(at.generation, code)]);
    expect(frozen(docker)).toEqual(after);
  });

  it("止まったコンテナ（PC の再起動の後）は、停止中と読んで一時停止も再開もせず、始める指示で再開する", async () => {
    const { docker, m, orders } = await setupPause();
    await process(m, PAUSE);
    for (const found of docker.containers.values()) Object.assign(found, { running: false, paused: false });
    orders.length = 0;
    expect((await m.state()).sessions).toEqual([{ session_id: SES, state: "stopped" }]);
    expect(await process(m, UNPAUSE)).toEqual([failed(3, "unpause_failed")]);
    expect(await process(m, { ...PAUSE, generation: 4 })).toEqual([failed(4, "pause_failed")]);
    expect(orders).toEqual([]);
    expect(await process(m, instruction({ generation: 5 }))).toMatchObject([{ kind: "running" }]);
    expect((await m.state()).sessions).toEqual([{ session_id: SES, state: "running" }]);
  });

  it("PC を休ませている間は、再開しない", async () => {
    let resting = false;
    const { docker, m } = await setupPause({ machineStopped: async () => resting });
    await process(m, PAUSE);
    resting = true;
    expect(await process(m, UNPAUSE)).toEqual([failed(3, "machine_stopped")]);
    expect(frozen(docker)).toEqual([true, true]);
  });

  const THAW = ["unpause sidecar", "unpause session"];
  // 再起動は、停止の指示の後に、サーバーが始める指示を出す
  it.each([
    { name: "停止", at: instruction({ generation: 3, kind: "stop" }), kind: "stopped", order: [...THAW, "prepare", "stop sidecar", "stop session"] },
    { name: "強制の停止", at: instruction({ generation: 3, kind: "stop", force: true }), kind: "stopped", order: [...THAW, "prepare force", "stop sidecar", "stop session"] },
    { name: "削除", at: instruction({ generation: 3, kind: "delete" }), kind: "deleted", order: [...THAW, "prepare", "stop sidecar", "stop session", "rm sidecar", "rm session"] },
  ])("一時停止から止めるか消す（$name）と、先に戻してから、支度を含む今の手順を通す", async ({ at, kind, order }) => {
    const { m, orders } = await setupPause();
    await process(m, PAUSE);
    orders.length = 0;
    expect(await process(m, at)).toMatchObject([{ kind }]);
    expect(orders).toEqual(order);
  });

  it("一時停止から止めた後、始める指示で動く（再起動）", async () => {
    const { m } = await setupPause();
    await process(m, PAUSE);
    await process(m, instruction({ generation: 3, kind: "stop" }));
    expect(await process(m, instruction({ generation: 4 }))).toMatchObject([{ kind: "running" }]);
  });

  it.each([
    { name: "再開", at: UNPAUSE },
    { name: "停止と再起動", at: instruction({ generation: 3, kind: "stop" }) },
    { name: "強制の停止と再起動", at: instruction({ generation: 3, kind: "stop", force: true }) },
    { name: "削除", at: instruction({ generation: 3, kind: "delete" }) },
    { name: "強制の削除", at: instruction({ generation: 3, kind: "delete", force: true }) },
  ])("予備タンクの判定で断られたら進めず（$name）、一時停止のまま残して storage_reserving を返す", async ({ at }) => {
    const forgotten: string[] = [];
    const { docker, m, orders, allowed } = await setupPause({ forgetCloudTokens: (id: string) => forgotten.push(id) });
    await process(m, PAUSE);
    [orders.length, forgotten.length, allowed.value] = [0, 0, false];
    expect(await process(m, at)).toEqual([failed(3, "storage_reserving")]);
    expect(frozen(docker)).toEqual([true, true]);
    expect([orders, forgotten]).toEqual([[], []]);
  });

  it("サイドカーを戻した後に予備タンクの判定で断られたら、サイドカーを凍らせ直す", async () => {
    const gate = { on: false, thawed: 0 };
    const { docker, m } = await setupPause();
    await process(m, PAUSE);
    const closing = manager(docker, { docker: guardDocker(docker.runner, () => !gate.on || (gate.thawed += 1) === 1) });
    gate.on = true;
    expect(await process(closing, UNPAUSE)).toEqual([failed(3, "storage_reserving")]);
    expect(frozen(docker)).toEqual([true, true]);
  });
});

describe("runCommand", () => {
  it("指示で一時停止して再開すると、ハートビートは paused から running に戻り、サーバーが動いたと受けた直後にクラウドの証明を取り直す", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server, clock } = h;
    const docker = fakeDocker();
    const written = () => docker.inputs.filter((c) => c.args.at(-1) === "write").length;
    const reported = () => server.heartbeats.at(-1)?.containers?.sessions?.find((s) => s.session_id === SES)?.state;
    const tokens: CloudTokens = { expires_at: new Date(clock.now() + 60 * 60_000).toISOString(), aws: { token: "acme-cloud-token", role_arn: "arn:aws:iam::123456789012:role/acme-deploy", session_name: SES } };
    // 本物のサーバーと同じく、一時停止の指示から、再開して動いた知らせを受けるまでは渡さない
    Object.defineProperty(server, "cloudTokens", { get: () => (server.sessionReports.some((r) => r.kind === "paused") && !server.sessionReports.some((r) => r.kind === "running" && r.generation === 3) ? null : tokens) });
    server.enabledTeams = [TEAM];
    const instruct = async (over: Parameters<typeof instruction>[0], kind: string): Promise<void> => {
      server.sessionInstructions = [instruction(over)];
      await h!.runUntil(() => server.sessionReports.some((r) => r.kind === kind && r.generation === (over?.generation ?? 1)));
      server.sessionInstructions = [];
    };
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    server.sessionInstructions = [instruction({ cloud_tokens: true })];
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "running"));
    await h.runUntil(() => reported() === "running");
    expect(written()).toBe(1);

    await instruct({ generation: 2, kind: "pause" }, "paused");
    await h.runUntil(() => reported() === "paused");
    expect(written()).toBe(1);

    await instruct({ generation: 3, kind: "unpause" }, "running");
    await h.runUntil(() => written() === 2);
    // 次のハートビートで気づくのを待たずに取り直している
    expect(reported()).toBe("paused");
    await h.runUntil(() => reported() === "running");
    // 期限はまだ先なので、続けては取り直さない
    await h.runFor(5 * 60_000);
    expect(written()).toBe(2);
  });

  it("一時停止をハートビートに paused で載せ、その間は exec を打たず、クラウドの証明も渡さない。戻すと running で載せ、証明をすぐ取り直す", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server, clock } = h;
    const docker = fakeDocker();
    const tokens = (n: number): CloudTokens => ({ expires_at: new Date(clock.now() + 20 * 60_000).toISOString(), aws: { token: `acme-cloud-token-${n}`, role_arn: "arn:aws:iam::123456789012:role/acme-deploy", session_name: SES } });
    const written = () => docker.inputs.filter((c) => c.args.at(-1) === "write").map((c) => (JSON.parse(c.input) as CloudTokens).aws?.token);
    const reported = () => server.heartbeats.at(-1)?.containers?.sessions?.find((s) => s.session_id === SES)?.state;
    server.cloudTokens = tokens(1);
    server.sessionInstructions = [instruction({ cloud_tokens: true })];
    server.enabledTeams = [TEAM];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "running"));
    await h.runUntil(() => reported() === "running");

    freeze(docker, true);
    await h.runUntil(() => reported() === "paused");
    await h.runFor(60_000);
    const [asked, before, logged] = [server.cloudTokenRequests.length, execs(docker).filter((c) => c.includes(NAMES.container)).length, h.io.err.length];
    server.cloudTokens = tokens(2);
    await h.runFor(40 * 60_000, 60_000);
    expect(reported()).toBe("paused");
    expect(execs(docker).filter((c) => c.includes(NAMES.container))).toHaveLength(before);
    expect([server.cloudTokenRequests.length, written()]).toEqual([asked, ["acme-cloud-token-1"]]);
    expect(h.io.err.slice(logged).join("\n")).not.toMatch(/session_container_problem|session_queue_not_read|session_state_unchecked/);

    server.cloudTokens = tokens(3);
    freeze(docker, false);
    await h.runUntil(() => reported() === "running");
    await h.runUntil(() => written().length === 2);
    expect(written()).toEqual(["acme-cloud-token-1", "acme-cloud-token-3"]);
  });
});
