import { appendFile, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OPEN_QUESTIONS_MAX } from "@nd-factory/contracts/rows/local";
import { SESSION_SKILLS_MAX } from "@nd-factory/contracts/session-commands";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import { makeContainer } from "./fixtures/collector.ts";
import { CONTAINER_ID, createHarness, START_MS, type Harness } from "./fixtures/run-harness.ts";
import { jsonlLine, writeSessionFile } from "./fixtures/sessions.ts";
import { SES } from "./fixtures/fake-docker.ts";
import { type FakeSocketServer, startSocketServer } from "./fixtures/websocket.ts";

// ハートビートに載せる手元の様子の現状固定（#3377）。会話・承認・停止から始めるテスト（run.test.ts など）に無い分かれ道

let h: Harness | undefined;
let ws: FakeSocketServer | undefined;
afterEach(async () => {
  await h?.cleanup();
  await ws?.close();
  h = undefined;
  ws = undefined;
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

  it("開いている質問を上限で切ったら、残りの数を会話の外に並べて載せる。載せる質問が同じで残りの数だけが変わっても、次の間隔を待たずに知らせ、切らなくなれば載せない（#4046）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const harness = h;
    const path = join(harness.fake.projects, "-work-app", "w-org.jsonl");
    await writeFile(path, jsonlLine(1));
    await writeSessionFile(harness.fake.relay, { id: "w-org", containerId: CONTAINER_ID, role: "organizer", transcriptPath: path });
    const ids = Array.from({ length: OPEN_QUESTIONS_MAX + 2 }, (_, n) => `${String(n).padStart(32, "0")}-1767398280000`);
    const fileOf = (id: string) => join(harness.fake.relay, "questions", `w-org.${id}.open`);
    await mkdir(join(harness.fake.relay, "questions"), { recursive: true });
    for (const id of ids) await writeFile(fileOf(id), "");
    const sent = () => harness.server.heartbeats.flatMap((beat) => beat.sessions.flatMap(({ open_questions }) => (open_questions === undefined ? [] : [[open_questions, beat.open_questions_remaining]])));
    const remaining = (count: number) => [{ container_id: CONTAINER_ID, session_id: "w-org", remaining: count }];
    const listed = ids.slice(2);
    harness.start();
    await harness.runUntil(() => sent().length > 0);
    expect(sent().at(-1)).toEqual([listed, remaining(2)]);
    for (const [n, expected] of [[0, remaining(1)], [1, undefined]] as const) {
      const before = { beats: sent().length, at: harness.clock.now() };
      await rm(fileOf(ids[n]!));
      await harness.runUntil(() => sent().length > before.beats);
      expect(sent().at(-1)).toEqual([listed, expected]);
      expect(harness.clock.now() - before.at).toBeLessThan(60_000);
    }
  });

  it("使える命令の Skill を上限で切ったら、残りの数を会話の外に並べて載せる。残りの数だけが変わっても送り直し、切らなくなれば載せない（#4025）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const harness = h;
    const container = await makeContainer(join(harness.root, "nd-relay"), SES, { dockerId: "d2" });
    harness.docker.ps = ["d1 running", "d2 running"];
    const path = join(container.projects, "-work-app", "w-org.jsonl");
    const listing = (count: number) => `${JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content: Array.from({ length: count }, (_, i) => `- skill-${i}: S.`).join("\n") } })}\n`;
    await writeFile(path, listing(SESSION_SKILLS_MAX + 2));
    const file = await writeSessionFile(container.dir, { id: "w-org", containerId: SES, role: "organizer", transcriptPath: path });
    const sent = () => harness.server.heartbeats.flatMap((beat) => beat.sessions.flatMap(({ commands }) => (commands === undefined ? [] : [[commands.skills.length, beat.session_skills_remaining]])));
    harness.start();
    await harness.runUntil(() => sent().length === 1);
    await appendFile(path, listing(SESSION_SKILLS_MAX + 1));
    await harness.runUntil(() => sent().length === 2);
    await appendFile(path, listing(SESSION_SKILLS_MAX));
    await harness.runUntil(() => sent().length === 3);
    await beats(harness, 2);
    const remaining = (count: number) => [{ container_id: SES, session_id: "w-org", count }];
    expect(sent()).toEqual([[SESSION_SKILLS_MAX, remaining(2)], [SESSION_SKILLS_MAX, remaining(1)], [SESSION_SKILLS_MAX, undefined]]);
    // 送り終えた一覧を、終わった知らせに載せ直さない（残りの数の無い一覧で上書きしない）
    await appendFile(path, listing(SESSION_SKILLS_MAX + 1));
    await harness.runUntil(() => sent().length === 4);
    await rm(file);
    await harness.runUntil(() => last(harness)?.sessions.some((s) => s.state?.kind === "ended") === true);
    expect([sent().length, last(harness)?.session_skills_remaining]).toEqual([4, undefined]);
  });
});

describe("手元の様子の読み取りが長いときの、会話の送信（#3520）", { timeout: 60_000 }, () => {
  const CHUNKS = "local_messages/create";
  /** ページは変化の印を 2 秒ごとに読むので、5 秒のうち、会話を送るまでに使えるのは 3 秒 */
  const SEND_WITHIN_MS = 3_000;
  /** セッションの多い PC で、ハートビートの前の読み取りにかかる長さ */
  const SLOW_MS = 20_000;

  /** 会話が 1 つある nd ランタイム。ハートビートの前の `docker ps` が `slowMs` かかる */
  const startTalk = async () => {
    ws = await startSocketServer();
    /** 真にすると、サーバーがハートビートを受けるたびに、すぐ次のハートビートを求める */
    const beating = { again: false };
    const respondWith = (kind: "heartbeat" | "chunks"): undefined => {
      if (kind === "heartbeat" && beating.again) ws!.send({ type: "wake" });
    };
    const harness = await createHarness({ server: { interval: 2, socketUrl: ws.url, respondWith } });
    h = harness;
    const path = join(harness.fake.projects, "-work-app", "talk.jsonl");
    await writeFile(path, jsonlLine(1));
    await writeSessionFile(harness.fake.relay, { id: "w-talk", containerId: CONTAINER_ID, role: "organizer", transcriptPath: path });
    const docker = { slowMs: 0, reads: 0 };
    const run: CommandRunner = async (args, opts) => {
      if (docker.slowMs > 0 && args[0] === "ps") {
        docker.reads += 1;
        await harness.clock.sleep(docker.slowMs);
      }
      return await harness.docker.run(args, opts);
    };
    harness.start({ collector: createCollectorContext(run, {}, join(harness.dir, "nd-runtime.mjs")) });
    const chunks = (): number => harness.server.paths.filter((one) => one.endsWith(CHUNKS)).length;
    await harness.runUntil(() => chunks() >= 1 && ws!.open() === 1);
    /** 会話ログに 1 行足し、サーバーが受けるまでの長さを返す */
    const say = async (): Promise<number> => {
      const [before, at] = [chunks(), harness.clock.now()];
      await appendFile(path, jsonlLine(2));
      await harness.runUntil(() => chunks() > before);
      return harness.clock.now() - at;
    };
    /** フロントが ndf設定の場所を開いた合図。間隔を待たずにハートビートを送る */
    const askBeat = async (): Promise<void> => await ws!.sendAndWait({ type: "settings" });
    return { harness, docker, beating, say, askBeat };
  };

  it("ハートビートの前の読み取りを待つ間も、会話ログに載った答えを 3 秒以内に送り、読み終えたらハートビートを送る", async () => {
    const { harness, docker, say, askBeat } = await startTalk();
    docker.slowMs = SLOW_MS;
    await askBeat();
    await harness.runUntil(() => docker.reads >= 1);
    const beaten = harness.server.heartbeats.length;
    expect(await say()).toBeLessThanOrEqual(SEND_WITHIN_MS);
    expect(harness.server.heartbeats).toHaveLength(beaten);
    await harness.runFor(SLOW_MS + 5_000);
    expect(harness.server.heartbeats).toHaveLength(beaten + 1);
    expect(last(harness)?.places).toHaveLength(1);
  });

  it.each([["一瞬で終わる", 0], ["長い", SLOW_MS]])("読み取りが%sハートビートが間を空けずに続いても、どの答えも 3 秒以内に送る", async (_name, slowMs) => {
    const { harness, docker, beating, say } = await startTalk();
    docker.slowMs = slowMs;
    const beaten = harness.server.heartbeats.length;
    beating.again = true;
    await ws!.sendAndWait({ type: "wake" });
    const took: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      await harness.runFor(9_000);
      took.push(await say());
    }
    expect(Math.max(...took)).toBeLessThanOrEqual(SEND_WITHIN_MS);
    expect(harness.server.heartbeats.length - beaten).toBeGreaterThanOrEqual(2);
  });
});
