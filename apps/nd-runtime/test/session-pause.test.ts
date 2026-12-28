import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CloudTokens, SessionPluginsOf } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import type { SessionManager } from "../src/session-containers.ts";
import { bad, fakeDocker, type FakeDocker, NAMES, ok, SES } from "./fixtures/fake-docker.ts";
import type { Harness } from "./fixtures/run-harness.ts";
import { instruction, manager, process, TEAM } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";
import { MACHINE_ID } from "./support.ts";

// 一時停止中のセッションを触らないこと（docs/nd-factory/session-pause.md の「一時停止の間に止めるもの」）。偽の Docker のコンテナを凍らせて確かめる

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

  it("一時停止の間は docker exec を打たず、置いたものと待機の印を忘れない。戻すと見回りが戻り、置き直さない", async () => {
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

    freeze(docker, true);
    const before = execs(docker).length;
    await patrol(m);
    await patrol(m);
    // 人が答えても、戻すまで待機から戻す手順を打たない
    m.wake(SES);
    await settle();
    expect(execs(docker)).toHaveLength(before);
    expect((await m.state()).sessions).toEqual([{ session_id: SES, state: "paused", standby_at: AT }]);

    freeze(docker, false);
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

describe("runCommand", () => {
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
