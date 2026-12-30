import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeContainer } from "./fixtures/collector.ts";
import { CONTAINER_ID, createHarness, START_MS, type Harness } from "./fixtures/run-harness.ts";
import { jsonlLine, writeSessionFile } from "./fixtures/sessions.ts";

// ハートビートに載せる手元の様子の現状固定（#3377）。会話・承認・停止から始めるテスト（run.test.ts など）に無い分かれ道

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const last = (harness: Harness) => harness.server.heartbeats.at(-1);
/** 次のハートビートから count 回ぶん進める */
const beats = async (harness: Harness, count: number): Promise<void> => {
  const target = harness.server.heartbeats.length + count;
  await harness.runUntil(() => harness.server.heartbeats.length >= target);
};

describe("現状固定: ハートビートの places", () => {
  /** 動いている c1・c2。会話ログの置き場は、c1 の方が新しい */
  const started = async (): Promise<Harness> => {
    h = await createHarness({ server: { interval: 60 } });
    const c2 = await makeContainer(join(h.root, "nd-relay"), "c2", { dockerId: "d2" });
    for (const [dir, ago] of [[h.fake.relay, 60_000], [c2.dir, 120_000]] as const) await utimes(dir, new Date(START_MS - ago), new Date(START_MS - ago));
    h.docker.ps = ["d1 running", "d2 running"];
    h.start();
    await h.runUntil(() => last(h!)?.places?.length === 2);
    return h;
  };
  const placesOf = (harness: Harness) => last(harness)!.places!.map((p) => [p.container_id, p.state]);

  it("止まった置き場は、最後に動いていたのが新しい順に載り、止まった後は最後に見た時刻が進まない", async () => {
    const harness = await started();
    harness.docker.ps = ["d1 exited", "d2 running"];
    await harness.runUntil(() => last(harness)?.places?.some((p) => p.state === "stopped") === true);
    expect(placesOf(harness)).toEqual([["c2", "running"], [CONTAINER_ID, "stopped"]]);
    const seen = () => last(harness)!.places!.find((p) => p.container_id === CONTAINER_ID)!.last_seen_at;
    const stoppedAt = seen();
    await beats(harness, 2);
    expect(seen()).toBe(stoppedAt);
    harness.docker.ps = ["d1 exited", "d2 exited"];
    await harness.runUntil(() => last(harness)?.places?.every((p) => p.state === "stopped") === true);
    expect(placesOf(harness)).toEqual([["c2", "stopped"], [CONTAINER_ID, "stopped"]]);
  });

  it("人が凍らせた開発コンテナは、止まったものとして載せる", async () => {
    const harness = await started();
    harness.docker.ps = ["d1 paused", "d2 running"];
    await beats(harness, 2);
    expect(placesOf(harness)).toContainEqual([CONTAINER_ID, "stopped"]);
  });

  it.each([
    ["止まった置き場を落とせば、全部ではない印を付ける（#3561）", ["d33 exited"], true],
    ["落としたのが消えた置き場だけなら、載っていないことが正しいので印を付けない", [], undefined],
  ])("上限で切るとき、%s", async (_name, last33, partial) => {
    h = await createHarness({ server: { interval: 60 } });
    for (let n = 2; n <= 33; n += 1) await makeContainer(join(h.root, "nd-relay"), `c${n}`, { dockerId: `d${n}` });
    h.docker.ps = [...Array.from({ length: 32 }, (_, n) => `d${n + 1} running`), ...last33];
    h.start();
    await h.runUntil(() => last(h!)?.places?.length === 32);
    expect([placesOf(h).some(([id]) => id === "c33"), last(h)?.places_partial]).toEqual([false, partial]);
  });

  it("docker ps を打てなかった回は、置き場が消えたと伝えず、places を載せない", async () => {
    const harness = await started();
    harness.docker.failPs = true;
    await beats(harness, 2);
    expect(last(harness)).not.toHaveProperty("places");
    harness.docker.failPs = false;
    await harness.runUntil(() => last(harness)?.places !== undefined);
    expect(placesOf(harness)).toHaveLength(2);
  });
});

describe("現状固定: ハートビートの sessions", () => {
  it("会話の NDF の番号を添え、プロセスの無くなった会話には、開いたままの問いを添えない", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const harness = h;
    const path = join(harness.fake.projects, "-work-app", "w-org.jsonl");
    await writeFile(path, jsonlLine(1));
    await writeSessionFile(harness.fake.relay, { id: "w-org", containerId: CONTAINER_ID, role: "organizer", transcriptPath: path, process: { pid: 4242, started: "100" } });
    const question = `${"0123456789abcdef".repeat(2)}-1767398280000`;
    const open = join(harness.fake.relay, "questions", `w-org.${question}.open`);
    await mkdir(join(harness.fake.relay, "questions"), { recursive: true });
    await writeFile(open, "");
    harness.docker.processes.set("d1", [`4242 (claude) S ${"0 ".repeat(18)}100 0`]);
    harness.start();
    const session = () => last(harness)?.sessions.find((s) => s.session_id === "w-org");
    await harness.runUntil(() => session()?.open_questions !== undefined);
    expect(session()).toMatchObject({ ndf_version: "11.4.1", open_questions: [question] });
    harness.docker.processes.set("d1", []);
    await harness.runUntil(() => harness.server.heartbeats.some((beat) => beat.sessions.some((s) => s.state?.kind === "ended")));
    const ended = harness.server.heartbeats.flatMap((beat) => beat.sessions).find((s) => s.state?.kind === "ended");
    expect(ended).not.toHaveProperty("open_questions");
    await rm(open);
  });
});
