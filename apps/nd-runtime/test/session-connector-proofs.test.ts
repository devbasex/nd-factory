import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ConnectorProof } from "@nd-factory/contracts/machine-endpoint";
import { sealCode } from "@nd-factory/core/sealed-code";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import { REFRESH_BEFORE_MS } from "../src/session-cloud-tokens.ts";
import { createConnectorProofKeeper } from "../src/session-connector-proofs.ts";
import { SECRETS_TMPFS } from "../src/session-secrets.ts";
import { bad, type FakeDocker, fakeDocker, SES } from "./fixtures/fake-docker.ts";
import { type Harness, readRunState } from "./fixtures/run-harness.ts";
import { DONE, instruction, manager, process, sessionCreates, TEAM } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";
import { MACHINE_ID } from "./support.ts";

// コネクタの証明の受け取りと差し替え（docs/nd-factory/connectors.md の「コネクタの証明」。#3117）

useSessionRoot();

const HOUR = 3_600_000;
const RELAY = "https://relay.example.com/";
const proofOf = (n: number): string => `acme-proof-${n}`.padEnd(43, "x");
const issuedAt = (ms: number, n: number): ConnectorProof => ({ proof: proofOf(n), expires_at: new Date(ms + HOUR).toISOString(), relay_url: RELAY });
/** コンテナの置き場へ打った手順と、書いた中身 */
const connectorCalls = (docker: FakeDocker) => docker.calls.flatMap((c) => (c.includes("connector") ? [c.at(-1)] : []));
const written = (docker: FakeDocker) => docker.inputs.filter((c) => c.args.at(-2) === "connector" && c.args.at(-1) === "write").map((c) => JSON.parse(c.input) as { proof: string; relay_url: string });

describe("始める途中の受け取り", () => {
  function setup() {
    const placed: (string | null)[] = [];
    const keeper = createConnectorProofKeeper({
      now: () => Date.parse("2026-12-28T00:00:00.000Z"),
      onDue: () => undefined,
      generationOf: () => 1,
      place: async (_id, issued) => {
        placed.push(issued?.proof ?? null);
        return true;
      },
    });
    /** 始めるのを待っている手順が解けたか */
    const waiting = () => {
      const state = { done: false };
      const taking = keeper.take(SES).then(() => (state.done = true));
      return { state, taking };
    };
    return { placed, keeper, waiting };
  }

  it("止めてから始めたと知らせるまでの間でも 1 つ受け取り、動いている一覧にまだ無くても捨てない", async () => {
    const { placed, keeper, waiting } = setup();
    await keeper.hold(SES);
    const { state, taking } = waiting();
    keeper.follow([]);
    expect([keeper.due(), state.done]).toEqual([true, false]);
    await keeper.exchange(async ({ public_key }) => ({ sealed: await sealCode(public_key, JSON.stringify(issuedAt(Date.parse("2026-12-28T00:00:00.000Z"), 1)), "connector-proof") }));
    await taking;
    expect([placed, keeper.due(), keeper.sessions()]).toEqual([[proofOf(1)], false, [SES]]);
  });

  it("送れなければ 3 回まで続けて試し、受け取れないと分かれば、始めるのを待たせない", async () => {
    const { keeper, waiting } = setup();
    const { state, taking } = waiting();
    const send = vi.fn(async () => null);
    for (let n = 0; n < 2; n += 1) await keeper.exchange(send);
    expect([keeper.due(), state.done]).toEqual([true, false]);
    await keeper.exchange(send);
    await taking;
    expect([send.mock.calls.length, keeper.due(), keeper.sessions()]).toEqual([3, false, [SES]]);
  });

  it("渡されないか、待っている間に頼むのをやめても、始めるのを待たせない", async () => {
    const refused = setup();
    const first = refused.waiting();
    await refused.keeper.exchange(async () => ({ sealed: null }));
    await first.taking;

    const cleared = setup();
    const second = cleared.waiting();
    await cleared.keeper.clear();
    await second.taking;
    expect([refused.placed, cleared.placed, cleared.keeper.sessions()]).toEqual([[], [null], []]);
  });
});

describe("セッションのコンテナ", () => {
  it("トグルが On なら、相談のコンテナにも証明の置き場を付け、会話の前に受け取る。Off なら頼まず、置き場も付けない", async () => {
    const consultation = { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", materials: [] } as never;
    for (const on of [true, false]) {
      const docker = fakeDocker();
      const started = () => docker.calls.some((c) => c.includes("/opt/nd-session/session.sh") && c.includes("start"));
      const taken: boolean[] = [];
      const m = manager(docker, { usesConnectors: () => on, takeConnectorProof: async () => void taken.push(started()) });
      expect(await process(m, instruction({ consultation, branch: "consult/notes" }))).toEqual([{ ...DONE, kind: "running" }]);
      expect([taken, started(), sessionCreates(docker)[0]?.includes(SECRETS_TMPFS)]).toEqual([on ? [false] : [], true, on]);
    }
  });

  it("始めるときと止めるときに、先に頼むのをやめて消す。始められなければ、受け取った分も消す", async () => {
    const docker = fakeDocker();
    const holdConnectorProof = vi.fn(async () => undefined);
    const m = manager(docker, { usesConnectors: () => true, takeConnectorProof: async () => undefined, holdConnectorProof });
    await process(m, instruction());
    expect(holdConnectorProof).toHaveBeenCalledTimes(1);
    await process(m, instruction({ generation: 2, kind: "stop" }));
    expect(holdConnectorProof).toHaveBeenCalledTimes(2);
    docker.scripts["start"] = bad(14, "起きません");
    expect(await process(m, instruction({ generation: 3 }))).toMatchObject([{ kind: "failed" }]);
    expect(holdConnectorProof).toHaveBeenCalledTimes(4);
  });

  it("証明は標準入力だけで渡し、置き場ごと消せる", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    expect([await m.placeConnectorProof(SES, issuedAt(0, 1)), await m.placeConnectorProof(SES, null)]).toEqual([true, true]);
    expect([connectorCalls(docker), written(docker)]).toEqual([["write", "remove"], [{ proof: proofOf(1), relay_url: RELAY }]]);
    expect(docker.calls.flat().join(" ")).not.toContain("acme-proof");
  });
});

/** `run` を通すテストは、負荷の高い所で既定の 5 秒に収まらない */
describe("runCommand: コネクタの証明", { timeout: 30_000 }, () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  /** セッションを 1 つ始め、動いていると知らせるまで進める */
  async function started(on: boolean) {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server, clock, dir } = h;
    const docker = fakeDocker();
    server.featureFlags = [{ name: "connectors", on }];
    server.connectorProof = issuedAt(clock.now(), 1);
    server.enabledTeams = [TEAM];
    await writeFile(join(dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(dir, "nd-runtime.mjs")) });
    // トグルは、ハートビートの応答で届く
    await h.runUntil(() => server.heartbeats.length > 0);
    server.sessionInstructions = [instruction()];
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "running"));
    return { h, server, docker, clock };
  }

  it("会話の前に受け取り、期限の 15 分前に入れ替える。止めると消して頼むのをやめる。証明を状態ディレクトリとログに残さない", async () => {
    const { h, server, docker, clock } = await started(true);
    const at = (step: string) => docker.calls.findIndex((c) => c.includes("/opt/nd-session/session.sh") && c.includes(step));
    expect([server.connectorProofRequests, written(docker)]).toEqual([[{ session_id: SES, generation: 1 }], [{ proof: proofOf(1), relay_url: RELAY }]]);
    expect(at("connector")).toBeLessThan(at("start"));
    expect(server.invalid).toBe(0);

    await h.runFor(HOUR - REFRESH_BEFORE_MS - 5 * 60_000, 60_000);
    expect(written(docker)).toHaveLength(1);
    server.connectorProof = issuedAt(clock.now(), 2);
    await h.runFor(6 * 60_000, 30_000);
    expect(written(docker).map(({ proof }) => proof)).toEqual([proofOf(1), proofOf(2)]);
    expect((await readRunState(h.dir)).connector_proof_sessions).toEqual([SES]);
    for (const name of await readdir(h.dir, { recursive: true })) expect(await readFile(join(h.dir, name), "utf8").catch(() => ""), name).not.toContain("acme-proof");

    server.sessionInstructions = [instruction({ generation: 2, kind: "stop" })];
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "stopped"));
    expect(connectorCalls(docker)).toEqual(["write", "write", "remove"]);
    await h.runFor(HOUR, 60_000);
    expect(server.connectorProofRequests).toHaveLength(2);
  });

  it("動いている間にトグルを Off にすると、コンテナから消して頼むのをやめる。On に戻すと受け取り直す", async () => {
    const { h, server, docker } = await started(true);
    server.featureFlags = [{ name: "connectors", on: false }];
    await h.runFor(HOUR, 60_000);
    expect([connectorCalls(docker), server.connectorProofRequests.length]).toEqual([["write", "remove"], 1]);
    server.featureFlags = [{ name: "connectors", on: true }];
    await h.runUntil(() => connectorCalls(docker).length === 3);
    expect(connectorCalls(docker).at(-1)).toBe("write");
  });

  it("トグルが Off の間に始めたセッションでは、証明を 1 度も頼まず、コンテナにも何も置かない", async () => {
    const { h, server, docker } = await started(false);
    await h.runFor(HOUR, 60_000);
    expect([server.connectorProofRequests, connectorCalls(docker)]).toEqual([[], []]);
  });
});
