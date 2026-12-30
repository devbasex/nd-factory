import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { allot } from "../src/concurrency.ts";
import { sessionNames } from "../src/session-containers.ts";
import { cleanupSidecarName, createStorageCleaner, startsStopped, storageCap, type StorageCleanerDeps } from "../src/storage-cleanup.ts";
import { createStorageMonitor } from "../src/storage.ts";
import { MACHINE_ID } from "./support.ts";

// 判断の要らない片付けと、段階に応じた抑制と停止（#1761。docs/nd-factory/disk-space.md の「溜まる元を絞る」「消し方」「止まっているセッションの片付け」「段階と動き」）

const GB = 1_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-21T00:00:00.000Z");
const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const SES2 = "ses_01890a5d-ac96-774b-bcce-0000000000a2";
const RECORDS = "/work/nd-acme/.ndf/state";

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const bad = (stderr = ""): CommandResult => ({ code: 1, stdout: "", stderr });

/** サイドカーの中の Docker。ビルドキャッシュの量と、中のコンテナ（ラベルと状態）を持つ */
type Inner = { cache: number; containers: { id: string; labels: Record<string, string>; status: "running" | "exited" }[] };
type PcContainer = { running: boolean; paused?: boolean; session: string; role: "session" | "docker" | "cleanup"; volume?: string };

const size = (text: string): number => Number(/^(\d+)GB$/.exec(text)?.[1]) * GB;

/** 偽の PC の Docker。セッションのコンテナ・サイドカー・一時のサイドカーと、サイドカーのデータのボリュームごとの中の Docker を持つ */
function fakeDocker() {
  const fake = {
    pc: new Map<string, PcContainer>(),
    /** データのボリュームの名前ごとの、中の Docker */
    inner: new Map<string, Inner>(),
    closed: new Set<string>(),
    /** 一時のサイドカーの Docker が応えないか */
    cleanupDown: false,
    /** コンテナの中の `/proc/self/uid_map`。空なら読めない */
    uidMap: "",
    calls: [] as string[][],
    runner: (async (args) => {
      fake.calls.push([...args]);
      const [first, second] = args;
      const name = String(args.at(-1));
      if (first === "container" && second === "inspect") {
        const found = fake.pc.get(name);
        if (found === undefined) return bad("No such container");
        return ok(args.includes("{{.Image}}") ? "sha256:session\n" : `${found.running} ${found.paused === true}\n`);
      }
      if (first === "rm" && args.includes("--force")) {
        fake.pc.delete(name);
        return ok();
      }
      if (first === "run" && name === "/proc/self/uid_map") return ok(fake.uidMap);
      if (first === "cp") return ok();
      if (first === "start") {
        const found = fake.pc.get(name);
        if (found === undefined) return bad("No such container");
        found.running = true;
        return ok();
      }
      if (first === "create" || (first === "run" && args.includes("--detach"))) {
        const option = (key: string) => args[args.indexOf(key) + 1] ?? "";
        const volume = /src=([^,]+)/.exec(option("--mount"))?.[1] ?? "";
        fake.pc.set(option("--name"), { running: first === "run", session: /session=(.+)$/.exec(args.find((a) => a.includes(".session=")) ?? "")?.[1] ?? "", role: "cleanup", volume });
        return ok("id\n");
      }
      if (first === "run") {
        // Issue の状態を読む一時のコンテナ（引数の末尾が記録の保存先と Issue の番号）
        const [records, issue] = args.slice(-2);
        return ok(fake.closed.has(`${records}#${issue}`) ? "CLOSED\n" : "OPEN\n");
      }
      if (first === "exec" && args[2] === "docker") {
        const target = fake.pc.get(String(second));
        if (target?.running !== true || target.paused === true) return bad("not running");
        if (target.role === "cleanup" && fake.cleanupDown) return bad("Cannot connect");
        const inner = fake.inner.get(target.volume ?? "") ?? { cache: 0, containers: [] };
        const rest = args.slice(5);
        if (rest[0] === "version") return ok();
        if (rest[0] === "builder" && rest[1] === "prune") {
          inner.cache = Math.min(inner.cache, size(rest[rest.indexOf("--max-used-space") + 1] ?? ""));
          return ok();
        }
        if (rest[0] === "ps") {
          const rows = inner.containers.filter((c) => c.status !== "running" && c.labels["ndf.issue"] !== undefined);
          return ok(rows.map((c) => `${c.id}\t${c.labels["ndf.issue"]}\t${c.labels["ndf.records"] ?? ""}`).join("\n"));
        }
        if (rest[0] === "rm") {
          const index = inner.containers.findIndex((c) => c.id === rest[1]);
          // --force の無い rm は、動いているコンテナを断る
          if (index === -1 || inner.containers[index]?.status === "running") return bad("cannot remove");
          inner.containers.splice(index, 1);
          return ok();
        }
        return bad("unknown");
      }
      return bad("unknown");
    }) as CommandRunner,
  };
  return fake;
}

/** セッションを置く。サイドカーのデータのボリュームは本物と同じ名前（sessionNames の images） */
function addSession(fake: ReturnType<typeof fakeDocker>, sessionId: string, running: boolean, inner: Inner): void {
  const names = sessionNames(sessionId, MACHINE_ID);
  fake.pc.set(names.container, { running, session: sessionId, role: "session" });
  fake.pc.set(names.sidecar, { running, session: sessionId, role: "docker", volume: names.images });
  fake.inner.set(names.images, inner);
}

const test = (id: string, issue: string | null, status: "running" | "exited", records = RECORDS) => ({ id, status, labels: (issue === null ? {} : { "ndf.issue": issue, "ndf.records": records }) as Record<string, string> });

function cleanerOf(fake: ReturnType<typeof fakeDocker>, clock: { now: number }, over: Partial<StorageCleanerDeps> = {}) {
  const warns: string[] = [];
  const cleaner = createStorageCleaner({
    docker: fake.runner,
    machineId: MACHINE_ID,
    now: () => clock.now,
    sessions: async () => [...fake.pc.values()].filter((c) => c.role === "session").map((c) => ({ session_id: c.session, state: c.running ? ("running" as const) : ("stopped" as const) })),
    logger: { info: () => undefined, warn: (msg) => void warns.push(msg) },
    wait: async () => undefined,
    ...over,
  });
  return { cleaner, warns };
}

describe("平常の片付け", () => {
  it("ローカル検証環境の片付けを、平常は期限どおりに、注意以上なら早めて呼び、消せなければ片付けられなかった数に入れる", async () => {
    const clock = { now: 0 };
    const asked: boolean[] = [];
    const failed: number[] = [];
    const { cleaner } = cleanerOf(fakeDocker(), clock, { cleanLocalEnvs: async (isTight) => (asked.push(isTight), !isTight), onCleaned: (summary) => void failed.push(summary.failed) });
    await cleaner.tick("normal");
    await cleaner.tick("attention");
    expect(asked).toEqual([false, true]);
    expect(failed.at(-1)).toBe(1);
  });

  it("動いているセッションのサイドカーのビルドキャッシュを 1 時間ごとに上限の 10 GB まで減らす", async () => {
    const fake = fakeDocker();
    const inner: Inner = { cache: 15 * GB, containers: [] };
    addSession(fake, SES, true, inner);
    const clock = { now: T0 };
    const { cleaner } = cleanerOf(fake, clock);
    await cleaner.tick("normal");
    expect(inner.cache).toBe(10 * GB);
    inner.cache = 30 * GB;
    clock.now = T0 + 30 * MIN;
    await cleaner.tick("normal");
    expect(inner.cache).toBe(30 * GB); // 1 時間に満たない
    clock.now = T0 + HOUR;
    await cleaner.tick("normal");
    expect(inner.cache).toBe(10 * GB);
  });

  it("止まっていて Issue の閉じたテスト用コンテナだけを消す。動いているもの・Issue の開いているもの・ラベルの無いものは残す", async () => {
    const fake = fakeDocker();
    const inner: Inner = { cache: 0, containers: [test("closed", "7", "exited"), test("busy", "7", "running"), test("open", "8", "exited"), test("mine", null, "exited")] };
    addSession(fake, SES, true, inner);
    fake.closed.add(`${RECORDS}#7`);
    await cleanerOf(fake, { now: T0 }).cleaner.tick("normal");
    expect(inner.containers.map((c) => c.id).sort()).toEqual(["busy", "mine", "open"]);
  });

  it("Issue の状態は、そのセッションの作業場所と gh のログインを読むだけでマウントした一時のコンテナで読む", async () => {
    const fake = fakeDocker();
    addSession(fake, SES, true, { cache: 0, containers: [test("closed", "7", "exited")] });
    fake.closed.add(`${RECORDS}#7`);
    await cleanerOf(fake, { now: T0 }).cleaner.tick("normal");
    const read = fake.calls.find((c) => c[0] === "run" && !c.includes("--detach"));
    const names = sessionNames(SES, MACHINE_ID);
    expect(read).toEqual(expect.arrayContaining(["--rm", "--cap-drop", "ALL", `type=volume,src=${names.work},dst=/work,readonly`, `type=volume,src=${names.auth},dst=/work/.nd/home/.config/gh,volume-subpath=gh,readonly`]));
  });

  it("ボリュームと、nd-factory が作っていないものを消さない", async () => {
    const fake = fakeDocker();
    addSession(fake, SES, true, { cache: 20 * GB, containers: [test("mine", null, "exited")] });
    addSession(fake, SES2, false, { cache: 20 * GB, containers: [] });
    // 利用者が自分で動かすコンテナ（nd-factory のラベルが無い）
    fake.pc.set("users-postgres", { running: false, session: "", role: "session" });
    const sessions = async () => [
      { session_id: SES, state: "running" as const },
      { session_id: SES2, state: "stopped" as const },
    ];
    await cleanerOf(fake, { now: T0 }, { sessions }).cleaner.tick("stop");
    // PC の Docker で消したのは、自分の作った一時のサイドカーだけ。ボリュームの操作と、まとめて消す操作は打たない
    const removed = fake.calls.filter((c) => c[0] === "rm").map((c) => String(c.at(-1)));
    expect(new Set(removed)).toEqual(new Set([cleanupSidecarName(SES2, MACHINE_ID)]));
    expect(fake.pc.has("users-postgres")).toBe(true);
    expect(fake.calls.filter((c) => c.includes("volume") && c[0] !== "run")).toEqual([]);
    expect(fake.calls.filter((c) => c.some((a) => a === "system" || a === "--volumes"))).toEqual([]);
    expect(fake.inner.get(sessionNames(SES, MACHINE_ID).images)?.containers.map((c) => c.id)).toEqual(["mine"]);
  });
});

describe("止まっているセッションの片付け", () => {
  it("セッションを起こさず、データのボリュームだけを持つネットワークの無い一時のサイドカーで片付け、終わったら消す", async () => {
    const fake = fakeDocker();
    const inner: Inner = { cache: 15 * GB, containers: [test("closed", "7", "exited")] };
    addSession(fake, SES, false, inner);
    fake.closed.add(`${RECORDS}#7`);
    await cleanerOf(fake, { now: T0 }).cleaner.tick("normal");
    expect(inner).toEqual({ cache: 10 * GB, containers: [] });
    const names = sessionNames(SES, MACHINE_ID);
    expect(fake.pc.get(names.container)?.running).toBe(false);
    expect(fake.pc.get(names.sidecar)?.running).toBe(false);
    expect(fake.calls.filter((c) => c[0] === "start")).toEqual([]);
    const started = fake.calls.find((c) => c[0] === "run" && c.includes("--detach")) ?? [];
    expect(started).toEqual(expect.arrayContaining(["--network", "none", `type=volume,src=${names.images},dst=/home/rootless/.local/share/docker`]));
    expect(started.filter((a) => a.startsWith("type=volume"))).toHaveLength(1);
    expect(fake.pc.has(cleanupSidecarName(SES, MACHINE_ID))).toBe(false);
  });

  it("PC の Docker が利用者の番号を置き換えていれば、一時のサイドカーにも番号の範囲を置いてから起こして片付ける（#2837）", async () => {
    const fake = fakeDocker();
    fake.uidMap = "         0       1000          1\n         1     100000      65536\n";
    const inner: Inner = { cache: 15 * GB, containers: [] };
    addSession(fake, SES, false, inner);
    await cleanerOf(fake, { now: T0 }).cleaner.tick("normal");
    const name = cleanupSidecarName(SES, MACHINE_ID);
    expect(fake.calls.filter((c) => ["create", "cp", "start"].includes(String(c[0]))).map((c) => [c[0], c[0] === "create" ? c[c.indexOf("--name") + 1] : c.at(-1)])).toEqual([["create", name], ["cp", `${name}:/etc/subuid`], ["cp", `${name}:/etc/subgid`], ["start", name]]);
    expect(inner.cache).toBe(10 * GB);
    expect(fake.pc.has(name)).toBe(false);
  });

  it("セッションのコンテナがすべて止まっていても、nd ランタイムだけで判断の要らない片付けが終わる", async () => {
    const fake = fakeDocker();
    const first: Inner = { cache: 40 * GB, containers: [test("a", "7", "exited")] };
    const second: Inner = { cache: 12 * GB, containers: [test("b", "9", "exited", "/work/nd-other/.ndf/state")] };
    addSession(fake, SES, false, first);
    addSession(fake, SES2, false, second);
    fake.closed.add(`${RECORDS}#7`).add("/work/nd-other/.ndf/state#9");
    await cleanerOf(fake, { now: T0 }).cleaner.tick("normal");
    expect([first, second]).toEqual([
      { cache: 10 * GB, containers: [] },
      { cache: 10 * GB, containers: [] },
    ]);
    expect([...fake.pc.values()].filter((c) => c.role === "cleanup")).toEqual([]);
  });

  it("片付けの途中でセッションが再開されたら、一時のサイドカーを止め、その後は片付けない", async () => {
    const fake = fakeDocker();
    const inner: Inner = { cache: 15 * GB, containers: [] };
    addSession(fake, SES, false, inner);
    fake.cleanupDown = true;
    let cleaner: ReturnType<typeof createStorageCleaner> | null = null;
    // 一時のサイドカーの Docker を待つ間に、本物のサイドカーを起こす前の呼び出しが来る
    const wait = async () => {
      fake.cleanupDown = false;
      await cleaner?.release(SES);
    };
    cleaner = cleanerOf(fake, { now: T0 }, { wait }).cleaner;
    await cleaner.tick("normal");
    expect(fake.pc.has(cleanupSidecarName(SES, MACHINE_ID))).toBe(false);
    expect(inner.cache).toBe(15 * GB);
  });

  /** 当てはまる最初の操作を、`open` を呼ぶまで止める Docker。操作は `open` の後に行う */
  const heldAt = (fake: ReturnType<typeof fakeDocker>, match: (args: readonly string[]) => boolean) => {
    let open = (): void => undefined;
    let reached = (): void => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const arrived = new Promise<void>((resolve) => (reached = resolve));
    let held = false;
    const docker: CommandRunner = async (args, opts) => {
      if (!held && match(args)) {
        held = true;
        reached();
        await gate;
      }
      return await fake.runner(args, opts);
    };
    return { docker, arrived, open: () => open() };
  };
  const cleanupName = cleanupSidecarName(SES, MACHINE_ID);
  const starts = (fake: ReturnType<typeof fakeDocker>) => fake.calls.filter((c) => c[0] === "run" && c.includes("--detach"));

  it.each([
    { at: "サイドカーの状態を読む間", match: (a: readonly string[]) => a[0] === "container", started: 0 },
    { at: "最初の rm の間", match: (a: readonly string[]) => a[0] === "rm", started: 0 },
    { at: "docker run の間", match: (a: readonly string[]) => a[0] === "run" && a.includes("--detach"), started: 1 },
  ])("$at に再開されたら、release が戻った後に一時のサイドカーは動いておらず、後から起きることも無い", async ({ match, started }) => {
    const fake = fakeDocker();
    const inner: Inner = { cache: 15 * GB, containers: [] };
    addSession(fake, SES, false, inner);
    const { docker, arrived, open } = heldAt(fake, match);
    const { cleaner, warns } = cleanerOf(fake, { now: T0 }, { docker });
    const ticking = cleaner.tick("normal");
    await arrived;
    let left: boolean | null = null;
    const releasing = cleaner.release(SES).then(() => (left = fake.pc.has(cleanupName)));
    open();
    await Promise.all([ticking, releasing]);
    expect(left).toBe(false);
    expect(fake.pc.has(cleanupName)).toBe(false);
    expect(starts(fake)).toHaveLength(started);
    expect(inner.cache).toBe(15 * GB);
    expect(warns).toEqual([]);
  });

  it("片付け終わったものを消す間に再開されたら、消し終わるまで release は戻らない", async () => {
    const fake = fakeDocker();
    addSession(fake, SES, false, { cache: 0, containers: [] });
    const { docker, arrived, open } = heldAt(fake, (a) => a[0] === "rm" && fake.pc.has(cleanupName));
    const { cleaner } = cleanerOf(fake, { now: T0 }, { docker });
    const ticking = cleaner.tick("normal");
    await arrived;
    let left: boolean | null = null;
    const releasing = cleaner.release(SES).then(() => (left = fake.pc.has(cleanupName)));
    open();
    await Promise.all([ticking, releasing]);
    expect(left).toBe(false);
  });

  it("release が戻って本物のサイドカーを起こしている間に片付けが始まっても、一時のサイドカーを起こさない", async () => {
    const fake = fakeDocker();
    const inner: Inner = { cache: 15 * GB, containers: [] };
    addSession(fake, SES, false, inner);
    const clock = { now: T0 };
    const { cleaner } = cleanerOf(fake, clock);
    await cleaner.release(SES);
    await cleaner.tick("normal");
    expect(starts(fake)).toEqual([]);
    // 起こし終わるはずの時間を過ぎても止まっていれば、また片付ける
    clock.now = T0 + HOUR;
    await cleaner.tick("normal");
    expect(inner.cache).toBe(10 * GB);
  });
});

describe("一時停止のセッションには触らない（#3004）", () => {
  const names = sessionNames(SES, MACHINE_ID);
  const pause = (fake: ReturnType<typeof fakeDocker>, ...targets: string[]): void => {
    for (const name of targets) Object.assign(fake.pc.get(name)!, { running: true, paused: true });
  };
  /** 状態を読むほかに Docker へ打ったもの */
  const touched = (fake: ReturnType<typeof fakeDocker>) => fake.calls.filter((c) => c[0] !== "container");
  /** 当てはまる最初の操作の直後に、セッションを凍らせる Docker */
  const pausedAfter = (fake: ReturnType<typeof fakeDocker>, match: (args: readonly string[]) => boolean): CommandRunner => {
    let done = false;
    return async (args, opts) => {
      const result = await fake.runner(args, opts);
      if (!done && match(args)) {
        done = true;
        pause(fake, names.container, names.sidecar);
      }
      return result;
    };
  };

  it.each([
    { at: "一覧で一時停止", state: "paused" as const, frozen: [names.container, names.sidecar] },
    { at: "一覧では動いている", state: "running" as const, frozen: [names.container, names.sidecar] },
    { at: "一覧では止まっている", state: "stopped" as const, frozen: [names.container, names.sidecar] },
    { at: "サイドカーだけが凍った", state: "running" as const, frozen: [names.sidecar] },
    { at: "セッションのコンテナだけが凍った", state: "running" as const, frozen: [names.container] },
  ])("$at セッションには docker exec を打たず、一時のサイドカーも起こさない", async ({ state, frozen }) => {
    const fake = fakeDocker();
    const inner: Inner = { cache: 15 * GB, containers: [] };
    addSession(fake, SES, true, inner);
    pause(fake, ...frozen);
    const { cleaner, warns } = cleanerOf(fake, { now: T0 }, { sessions: async () => [{ session_id: SES, state }] });
    await cleaner.tick("stop");
    expect(touched(fake)).toEqual([]);
    expect(inner.cache).toBe(15 * GB);
    expect(warns).toEqual([]);
  });

  it("セッションのコンテナが凍っていれば、サイドカーが止まっていても一時のサイドカーを起こさない", async () => {
    const fake = fakeDocker();
    addSession(fake, SES, false, { cache: 15 * GB, containers: [] });
    pause(fake, names.container);
    await cleanerOf(fake, { now: T0 }, { sessions: async () => [{ session_id: SES, state: "stopped" }] }).cleaner.tick("stop");
    expect(touched(fake)).toEqual([]);
  });

  it.each([
    { at: "前の回の残りを消した後", uidMap: "", match: (a: readonly string[]) => a[0] === "rm" },
    { at: "番号の範囲を置いた後", uidMap: "         0       1000          1\n         1     100000      65536\n", match: (a: readonly string[]) => a[0] === "cp" && String(a.at(-1)).endsWith("/etc/subgid") },
  ])("止まったサイドカーを片付けの対象に選び、$at に凍ったら、一時のサイドカーを起こさない", async ({ uidMap, match }) => {
    const fake = fakeDocker();
    fake.uidMap = uidMap;
    const inner: Inner = { cache: 15 * GB, containers: [] };
    addSession(fake, SES, false, inner);
    const { cleaner, warns } = cleanerOf(fake, { now: T0 }, { docker: pausedAfter(fake, match) });
    await cleaner.tick("normal");
    expect(fake.calls.filter((c) => c[0] === "start" || c[0] === "exec" || (c[0] === "run" && c.includes("--detach")))).toEqual([]);
    expect(fake.pc.has(cleanupSidecarName(SES, MACHINE_ID))).toBe(false);
    expect(inner.cache).toBe(15 * GB);
    expect(warns).toEqual([]);
  });

  it("動いているサイドカーの片付けの途中で凍ったら、続きの docker exec を打たず、失敗として残さない", async () => {
    const fake = fakeDocker();
    const inner: Inner = { cache: 15 * GB, containers: [test("closed", "7", "exited")] };
    addSession(fake, SES, true, inner);
    fake.closed.add(`${RECORDS}#7`);
    const { cleaner, warns } = cleanerOf(fake, { now: T0 }, { docker: pausedAfter(fake, (a) => a.includes("prune")) });
    await cleaner.tick("normal");
    expect(fake.calls.filter((c) => c[0] === "exec")).toHaveLength(1);
    expect(inner.containers.map((c) => c.id)).toEqual(["closed"]);
    expect(warns).toEqual([]);
  });

  it("再開したら、次の回にまた片付ける", async () => {
    const fake = fakeDocker();
    const inner: Inner = { cache: 15 * GB, containers: [] };
    addSession(fake, SES, true, inner);
    pause(fake, names.container, names.sidecar);
    const clock = { now: T0 };
    const { cleaner } = cleanerOf(fake, clock);
    await cleaner.tick("normal");
    for (const name of [names.container, names.sidecar]) fake.pc.get(name)!.paused = false;
    clock.now = T0 + HOUR;
    await cleaner.tick("normal");
    expect(inner.cache).toBe(10 * GB);
  });
});

describe("段階と片付け", () => {
  it("段階が悪くなればすぐに片付け、注意以上ではビルドキャッシュを 2 GB まで減らす", async () => {
    const fake = fakeDocker();
    const inner: Inner = { cache: 15 * GB, containers: [] };
    addSession(fake, SES, true, inner);
    const clock = { now: T0 };
    const { cleaner } = cleanerOf(fake, clock);
    await cleaner.tick("normal");
    inner.cache = 15 * GB;
    clock.now = T0 + 10 * MIN;
    await cleaner.tick("attention");
    expect(inner.cache).toBe(2 * GB);
    // 平常へ戻ってから、また悪くなったときも待たない
    inner.cache = 15 * GB;
    clock.now = T0 + 20 * MIN;
    await cleaner.tick("normal");
    clock.now = T0 + 30 * MIN;
    await cleaner.tick("attention");
    expect(inner.cache).toBe(2 * GB);
  });

  it("減る速さから停止の下限までの見込みを出し、固定の下限（60 GB）より多い空きのうちに片付けが始まる", async () => {
    const root = await mkdtemp(join(tmpdir(), "nd-runtime-cleanup-"));
    try {
      const fake = fakeDocker();
      const inner: Inner = { cache: 15 * GB, containers: [] };
      addSession(fake, SES, true, inner);
      const clock = { now: T0 };
      let free = 200 * GB;
      const monitor = createStorageMonitor({
        dir: root,
        io: { platform: "linux", home: "/home/u", env: {}, exec: async () => ({ code: 1, output: "" }) },
        docker: async (args) => (args[0] === "info" ? ok(JSON.stringify({ OperatingSystem: "Ubuntu", DockerRootDir: "/var/lib/docker" })) : ok("")),
        now: () => clock.now,
        logger: { info: () => undefined, warn: () => undefined },
        procVersion: async () => "Linux",
        statfs: async () => ({ bavail: free / 4096, bsize: 4096, blocks: (460 * GB) / 4096 }),
      });
      const { cleaner } = cleanerOf(fake, clock);
      await monitor.tick();
      await cleaner.tick(monitor.stage());
      inner.cache = 15 * GB;
      // 1 時間に 8 GB ずつ減る。2 時間後に 184 GB で、20 GB まで約 20 時間の見込み
      for (let i = 1; i <= 24; i++) {
        clock.now = T0 + i * 5 * MIN;
        free = (200 - (8 * i) / 12) * GB;
        await monitor.tick();
        if (monitor.stage() === "attention") break;
        // 平常の 1 時間ごとの片付けは、ここでは来ない（2 時間の間に 1 回来るので、その分は戻す）
        await cleaner.tick(monitor.stage());
        inner.cache = 15 * GB;
      }
      expect(monitor.stage()).toBe("attention");
      expect(free).toBeGreaterThan(60 * GB);
      await cleaner.tick(monitor.stage());
      expect(inner.cache).toBe(2 * GB);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// 現状固定: 構造を変える前の実装の出力をそのまま期待値にした（#3294）
describe("片付けの結果の知らせ", () => {
  const reported = (fake: ReturnType<typeof fakeDocker>, over: Partial<StorageCleanerDeps> = {}) => {
    const logs: unknown[] = [];
    const cleaned: unknown[] = [];
    const logger: StorageCleanerDeps["logger"] = { info: (...line) => void logs.push(["info", ...line]), warn: (...line) => void logs.push(["warn", ...line]) };
    return { ...cleanerOf(fake, { now: T0 }, { logger, onCleaned: (summary) => cleaned.push(summary), ...over }), logs, cleaned };
  };
  /** 当てはまる操作だけが失敗する Docker */
  const failing = (fake: ReturnType<typeof fakeDocker>, match: (args: readonly string[]) => boolean): CommandRunner => async (args, opts) => (match(args) ? bad() : await fake.runner(args, opts));

  it("片付けたセッションと消したテスト用コンテナを数えて知らせ、セッションが無ければ知らせない", async () => {
    const fake = fakeDocker();
    const { cleaner, logs, cleaned } = reported(fake);
    await cleaner.tick("normal");
    expect([logs, cleaned]).toEqual([[], []]);
    addSession(fake, SES, true, { cache: 0, containers: [test("a", "7", "exited"), test("b", "7", "exited"), test("open", "8", "exited")] });
    addSession(fake, SES2, false, { cache: 0, containers: [] });
    fake.closed.add(`${RECORDS}#7`);
    await cleaner.tick("attention");
    expect(logs).toEqual([
      ["info", "storage_cleaned", { session_id: SES, test_containers: 2 }],
      ["info", "storage_cleaned", { session_id: SES2, test_containers: 0 }],
    ]);
    expect(cleaned).toEqual([{ sessions: 2, test_containers: 2, failed: 0 }]);
  });

  it("ビルドキャッシュを減らせなければ失敗に数え、テスト用コンテナの片付けは続ける", async () => {
    const fake = fakeDocker();
    addSession(fake, SES, true, { cache: 0, containers: [test("a", "7", "exited")] });
    fake.closed.add(`${RECORDS}#7`);
    const { cleaner, logs, cleaned } = reported(fake, { docker: failing(fake, (a) => a.includes("prune")) });
    await cleaner.tick("normal");
    expect(logs).toEqual([
      ["warn", "storage_cleanup_failed", { session_id: SES, target: "build_cache" }],
      ["info", "storage_cleaned", { session_id: SES, test_containers: 1 }],
    ]);
    expect(cleaned).toEqual([{ sessions: 1, test_containers: 1, failed: 1 }]);
  });

  it.each([
    { at: "一時のサイドカーを起こせない", match: (a: readonly string[]) => a.includes("--detach"), waits: 0 },
    { at: "一時のサイドカーの Docker が応えない", match: (a: readonly string[]) => a.includes("version"), waits: 60 },
  ])("$at なら失敗に数え、一時のサイドカーを残さない", async ({ match, waits }) => {
    const fake = fakeDocker();
    addSession(fake, SES, false, { cache: 0, containers: [] });
    const waited: number[] = [];
    const { cleaner, logs, cleaned } = reported(fake, { docker: failing(fake, match), wait: async (ms) => void waited.push(ms) });
    await cleaner.tick("normal");
    expect(waited).toEqual(Array.from({ length: waits }, () => 1_000));
    expect(logs).toEqual([["warn", "storage_cleanup_failed", { session_id: SES, target: "cleanup_sidecar" }]]);
    expect(cleaned).toEqual([{ sessions: 0, test_containers: 0, failed: 1 }]);
    expect(fake.pc.has(cleanupSidecarName(SES, MACHINE_ID))).toBe(false);
  });

  it("セッションの一覧を読めなければ失敗に数え、次の回はまた片付ける", async () => {
    const fake = fakeDocker();
    let broken = true;
    const sessions = async () => {
      if (broken) throw new Error("一覧を読めない");
      return [{ session_id: SES, state: "running" as const }];
    };
    addSession(fake, SES, true, { cache: 0, containers: [] });
    const { cleaner, logs, cleaned } = reported(fake, { sessions });
    await cleaner.tick("normal");
    expect(logs).toEqual([["warn", "storage_cleanup_failed", { target: "sessions" }]]);
    broken = false;
    await cleaner.tick("attention");
    expect(cleaned).toEqual([
      { sessions: 0, test_containers: 0, failed: 1 },
      { sessions: 1, test_containers: 0, failed: 0 },
    ]);
  });
});

describe("抑制と停止", () => {
  const load = (id: string, running: number, waiting: number) => ({ id, running, waiting, limit: null, planned: true });

  it("抑制はマシン全体の上限を半分（切り上げ）に、停止は今動いている数に固定し、平常と注意は変えない", () => {
    expect([storageCap("normal", 9), storageCap("attention", 9), storageCap("throttle", 9), storageCap(null, 9)]).toEqual([9, 9, 5, 9]);
    // 停止: 動いている 3 件は止めず、待っている Issue に新しいスロットを渡さない
    const stopped = allot([load("a", 2, 3), load("b", 1, 2)], { container: 5, machine: storageCap("stop", 20) }, new Map(), null);
    expect([...stopped.limits.values()].reduce((a, b) => a + b, 0)).toBe(3);
    // 空きが戻れば、元の上限で割り振る
    const back = allot([load("a", 2, 3), load("b", 1, 2)], { container: 5, machine: storageCap("normal", 20) }, new Map(), null);
    expect([...back.limits.values()].reduce((a, b) => a + b, 0)).toBe(8);
  });

  it("停止の段階だけ新しいセッションと再開を止める", () => {
    expect([startsStopped("stop"), startsStopped("throttle"), startsStopped("normal"), startsStopped(null)]).toEqual([true, false, false, false]);
  });
});
