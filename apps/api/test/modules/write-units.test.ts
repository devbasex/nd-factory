import { withMarks } from "@nd-factory/core/change-marks";
import type { Db } from "@nd-factory/core/db";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { touchReadMark } from "../../src/modules/local/reads.ts";
import { queuesHeartbeat } from "../../src/modules/local/session-containers/queues.ts";
import { bodyOf, type Env, heartbeatBody, MCH, newEnv, NOW, OWNER, register, send, serverNonceOf } from "./machine-harness.ts";
import { joinConversations } from "./conversation-split.ts";
import { joinStored } from "./machine-split.ts";
import { pcOf } from "./short-heartbeat-harness.ts";
import { busyMachine, DAY, isoOf, sesOf } from "./read-units-harness.ts";
import { SES, world } from "./world.ts";

// 主な操作の 1 回あたりの書き込み単位が、上限（issues/3522/design.md の「操作ごとの書き込みの上限」）を超えないこと（#3573）。
// 単位は、偽の表の行の大きさから DynamoDB の数え方で数える（1 KB ごとに 1。更新は前と後の大きい方の行。まとめ書きは 2 倍）。
// 照合の行のように 1 KB に近い行があるので、大きさも JSON の長さでなく DynamoDB の決まり（数は 2 桁で 1 バイト、一覧と写像は 3 バイトと要素ごとに 1 バイト）で数える

const KB = 1024;
const MIN = 60_000;

const textBytes = (text: string): number => Buffer.byteLength(text);
function valueBytes(value: unknown): number {
  if (typeof value === "string") return textBytes(value);
  if (typeof value === "number") return Math.ceil(String(value).replaceAll(/^-|\.|0+$/g, "").length / 2) + 1;
  if (value instanceof Uint8Array) return value.length;
  if (value === null || typeof value !== "object") return 1;
  if (Array.isArray(value)) return value.reduce<number>((sum, one) => sum + 1 + valueBytes(one), 3);
  return Object.entries(value).reduce((sum, [name, one]) => sum + 1 + textBytes(name) + valueBytes(one), 3);
}
const rowBytes = (row: object): number => Object.entries(row).reduce((sum, [name, value]) => sum + textBytes(name) + valueBytes(value), 0);

type Written = { readonly kind: string; readonly units: number };

const kindOf = ({ pk, sk }: { readonly pk: string; readonly sk: string | null }): string => {
  if (sk?.includes("#CHUNK#") === true) return "CHUNK";
  return pk.startsWith("PROOF#") && sk !== "BEFORE" ? "PROOF" : (sk?.split("#")[0] ?? pk);
};

/** 渡した Db の書き込みに数えを挟む。返す関数は、前に呼んだ後の分を返して空にする */
function writesOf(db: Db, table: Env["table"]): () => Written[] {
  let written: Written[] = [];
  const metered = (single: boolean, given: Parameters<Db["transactWrite"]>[0], write: () => Promise<void>) => {
    // 変化の印の行も同じ確定で書く。1 行だけの書き込みは、印を足すとまとめ書きになる
    const items = withMarks(given);
    const perKb = single && items.length === 1 ? 1 : 2;
    const sizesOf = () => items.map((item) => rowBytes(table.row(item.table, item.key) ?? {}));
    const before = sizesOf();
    return write().then(() => {
      const after = sizesOf();
      written.push(...items.map((item, n) => ({ kind: kindOf(item.key), units: Math.ceil(Math.max(1, before[n]!, after[n]!) / KB) * perKb })));
    });
  };
  const { transactWrite, writeOne } = db;
  Object.assign(db, {
    transactWrite: (items: Parameters<Db["transactWrite"]>[0]) => metered(false, items, () => transactWrite(items)),
    writeOne: (item: Parameters<Db["writeOne"]>[0]) => metered(true, [item], () => writeOne(item)),
  } satisfies Partial<Db>);
  return () => {
    const taken = written;
    written = [];
    return taken;
  };
}

const unitsOf = (written: readonly Written[]): number => written.reduce((sum, { units }) => sum + units, 0);
const kindsOf = (written: readonly Written[]): string[] => written.map(({ kind }) => kind).sort();

const FILE = "0123456789abcdef-0";
const LOG = new TextEncoder().encode("0123456789".repeat(2_000));
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const chunk = (from: number, length: number) => {
  const body = LOG.slice(from, from + length);
  const tail = from === 0 ? "" : sha(LOG.slice(Math.max(0, from - 4 * KB), from));
  return { file_id: FILE, container_id: sesOf(0), session_id: "talk-0", role: "organizer", offset: from, length, sha256: sha(body), prev_tail_sha256: tail, read_at: isoOf(NOW), body: Buffer.from(body).toString("base64") };
};
// 会話 10 本と、動いている置き場
const beatAt = (ms: number) =>
  heartbeatBody({
    collector: "running",
    places: [{ container_id: "dev-0", container_name: "acme-dev", state: "running", last_seen_at: isoOf(ms) }],
    containers: { state: "ready", sessions: [], free_memory_bytes: ms % 1_000_000 },
    storage: { stage: "normal", reasons: [], kind: "docker_desktop_mac", free_bytes: 55_000_000_000, total_bytes: 460_000_000_000, forecast_seconds: null, top: [{ name: "docker:Build Cache", bytes: 15_460_000_000 }], measured_at: isoOf(ms) },
    sessions: Array.from({ length: 10 }, (_, n) => ({ container_id: sesOf(n), session_id: "talk-0", name: "acme の実装を進める", role: "organizer", started_at: isoOf(NOW - DAY), ndf_version: "12.20.12", open_questions: [], state: { kind: "working", at: isoOf(ms) } })),
  });

/** 実際に近い大きさのマシンと会話で、続けて要求を送る PC。token の組と分ごとの数は、形の上限いっぱいまで置く */
async function pc() {
  const minutes = Array.from({ length: 10 }, (_, n) => `${NOW - (n + 1) * MIN + 30_000}:minute-${n}`).reverse();
  const days = Object.fromEntries(Array.from({ length: 30 }, (_, n) => [isoOf(NOW - n * DAY).slice(0, 10), 1_234_567]));
  const e = await newEnv({ machine: { ...busyMachine(NOW), recent_jtis: [...busyMachine(NOW).recent_jtis, ...minutes], stored_bytes_by_day: days, sessions_listed: true } });
  let { token, nonce } = await register(e, beatAt(NOW));
  const take = writesOf(e.deps.db, e.table);
  /** 要求を 1 つ送り、書いた行を返す */
  const post = async (path: string, body: object): Promise<Written[]> => {
    take();
    const response = await send(e, { path: `/v1/machine/${path}`, body, token, nonce });
    expect(response.statusCode).toBe(200);
    nonce = serverNonceOf(response) || nonce;
    const replied = bodyOf(response)["token"];
    if (typeof replied === "string") token = replied;
    return take();
  };
  const key = { pk: `USER#${OWNER}`, sk: `MACHINE_AUTH#${MCH}` };
  const fillTokens = () => {
    const auth = e.table.row("local", key) as { token_sha256: { retired: string[] } };
    e.table.seed("local", { ...auth, token_sha256: { ...auth.token_sha256, retired: Array.from({ length: 5 }, (_, n) => sha(new Uint8Array([n]))) } } as never);
  };
  fillTokens();
  return { e, post };
}

describe("手元のマシンの要求 1 回の書き込み単位", () => {
  it("自分では何も書かない要求は、照合の行と proof の行だけの 2 単位（ハートビートの直後の 1 回は 3 単位）に収まる", async () => {
    const { e, post } = await pc();
    // ハートビートの直後の 1 回だけは、送った未使用の token の分で照合の行が 1 KB を超える
    const first = await post("local_inputs/list", {});
    expect([kindsOf(first), unitsOf(first) <= 3]).toEqual([["MACHINE_AUTH", "PROOF"], true]);
    const written = await post("local_inputs/list", {});
    expect(e.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE_AUTH#${MCH}` })?.["request_counts"]).toHaveLength(5);
    expect(kindsOf(written)).toEqual(["MACHINE_AUTH", "PROOF"]);
    expect(unitsOf(written)).toBeLessThanOrEqual(2);
  });

  it("中身の変わらないハートビートは、短い道の控えを含めて 10 単位に、会話 10 本の確かめた時刻を進める回も 30 単位に収まり、マシンの行と送り済みの位置の行を書かない", async () => {
    const { e, post } = await pc();
    const beat = async (ms: number) => {
      e.clock.ms = NOW + ms;
      return post("heartbeats/create", beatAt(NOW + ms));
    };
    const still = await beat(30_000);
    expect(kindsOf(still)).toEqual(["MACHINE_AUTH", "MACHINE_PULSE", "MARK", "MARK", "PROOF"]);
    expect(unitsOf(still)).toBeLessThanOrEqual(10);
    const checked = await beat(MIN);
    expect(kindsOf(checked)).toEqual(["MACHINE_AUTH", "MACHINE_PULSE", "MARK", "MARK", "PROOF", ...Array.from({ length: 10 }, () => "SESSION")]);
    expect(unitsOf(checked)).toBeLessThanOrEqual(30);
  });

  it("見ている間の 2 秒ごとの、中身の変わらないハートビートは、30 秒の 15 回で 45 単位に収まり、様子の行を 10 秒に 1 回だけ書く", async () => {
    const w = world();
    const take = writesOf(w.db, w.table);
    const at = await pcOf(w, { on: true });
    await at.quiet();
    take();
    for (let n = 0; n < 15; n += 1) {
      expect((await at.beat()).status).toBe(200);
      expect(w.now.ms - Date.parse(String(at.pulse()["last_heartbeat_at"]))).toBeLessThan(10_000);
      expect(at.mark()["last_heartbeat_at"]).toBe(at.pulse()["last_heartbeat_at"]);
    }
    const written = take();
    expect(kindsOf(written).filter((kind) => kind === "MACHINE_PULSE").length).toBeLessThanOrEqual(3);
    expect(unitsOf(written)).toBeLessThanOrEqual(45);
  });

  it("様子の行を書かない回でも、会話の状態の変化は次のハートビートで保存する", async () => {
    const w = world();
    w.session();
    const at = await pcOf(w, { on: true });
    const talk = (kind: string) => ({ sessions: [{ container_id: SES, session_id: "talk-0", name: "acme", role: "organizer", started_at: isoOf(NOW), open_questions: [], state: { kind, at: isoOf(w.now.ms) } }] });
    for (let n = 0; n < 6; n += 1) await at.beat(talk("working"));
    const seen = at.pulse()["last_heartbeat_at"];
    expect((await at.beat(talk("waiting"))).status).toBe(200);
    expect(at.pulse()["last_heartbeat_at"]).toBe(seen);
    expect(w.table.row("local", { pk: `MACHINE#${MCH}`, sk: `SESSION#${SES}#talk-0` })).toMatchObject({ state: { kind: "waiting" } });
  });

  it("3 KB の本文 1 つの会話の送信は、19 単位に収まり、マシンの行と末尾の行を書かない", async () => {
    const { post } = await pc();
    await post("local_messages/create", { chunks: [chunk(0, 8 * KB)] });
    const written = await post("local_messages/create", { chunks: [chunk(8 * KB, 3 * KB)] });
    expect(kindsOf(written)).toEqual(["CHUNK", "FILES", "MACHINE_AUTH", "MACHINE_BYTES", "MARK", "PROOF", "SESSION"]);
    expect(unitsOf(written)).toBeLessThanOrEqual(19);
  });

  it("約 23 KB の ndf設定の写しの報告は 25 単位に収まり、マシンの行を書かない", async () => {
    const { e, post } = await pc();
    const values = Array.from({ length: 100 }, (_, n) => ({ key: `acme.setting_${n}`, value: "v".repeat(135), scope: "project", path: "/work/acme/.ndf/settings.json", merged: [], unused: [] }));
    const reading = { place: "pc", ndf_version: "12.4.2", definitions_digest: null, values, unknown: [], problem: null, read_at: isoOf(NOW) };
    await post("local_inputs/list", {});
    const written = await post("ndf_setting_reports/create", { reading });
    expect(kindsOf(written)).toEqual(["MACHINE_AUTH", "NDF_VALUES", "PROOF"]);
    expect(rowBytes(e.table.row("local", { pk: `MACHINE#${MCH}`, sk: "NDF_VALUES#pc" }) ?? {})).toBeGreaterThan(22 * KB);
    expect(unitsOf(written)).toBeLessThanOrEqual(25);
  });

  it("前の形のマシンと会話は、次の 1 回だけ大きい行を書いて移り、その次からは上限に収まる", async () => {
    const { e, post } = await pc();
    joinStored(e.table, { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` });
    joinConversations(e.table);
    e.clock.ms = NOW + MIN;
    const moving = await post("heartbeats/create", beatAt(e.clock.ms));
    expect(kindsOf(moving).filter((kind) => kind === "MACHINE" || kind === "FILES")).toEqual([...Array.from({ length: 10 }, () => "FILES"), "MACHINE"]);
    e.clock.ms = NOW + 2 * MIN;
    const next = await post("heartbeats/create", beatAt(e.clock.ms));
    expect(kindsOf(next)).not.toContain("MACHINE");
    expect(unitsOf(next)).toBeLessThanOrEqual(30);
  });
});

describe("1 行だけの書き込みの単位", () => {
  const measured = async (write: (db: Db, w: ReturnType<typeof world>) => Promise<unknown>) => {
    const w = world();
    w.session({ session_id: SES });
    const take = writesOf(w.db, w.table);
    await write(w.db, w);
    return take();
  };

  it("12 KB のキュー 1 本の報告は、印の行とのまとめ書きで 26 単位に収まる", async () => {
    const run = (n: number) => ({ repo: "web", issue: n, title: "作業の題".repeat(20), result: "merged", step: null, reason: null, pr: n, usd: 1, started_at: isoOf(NOW), updated_at: isoOf(NOW), steps: [] });
    const queue = { status_version: "1", state: "running", concurrency: 5, running: 0, items: [], runs: Array.from({ length: 30 }, (_, n) => run(n + 1)) };
    expect(rowBytes(queue)).toBeGreaterThan(11 * KB);
    const written = await measured((db, w) => queuesHeartbeat(db, MCH, [{ session_id: SES, queue }] as never, w.now.ms));
    expect(kindsOf(written)).toEqual(["MARK", "QUEUE"]);
    expect(unitsOf(written)).toBeLessThanOrEqual(26);
  });

  it("最終閲覧時刻は 1 単位に収まる", async () => {
    const written = await measured((db, w) => touchReadMark({}, db, OWNER as never, w.now.ms));
    expect(kindsOf(written)).toEqual(["LOCAL_READ"]);
    expect(unitsOf(written)).toBe(1);
  });
});
