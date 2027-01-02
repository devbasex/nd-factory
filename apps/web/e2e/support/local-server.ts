import { STOPPED_CONTAINER_STATES } from "@nd-factory/contracts/rows/local";
import { expect, type Page, type Route } from "@playwright/test";

// 手元のマシンと手元の会話の e2e（R17・R2・R14）が、API の操作を、作り物のサーバーとして返す。
// ネットワークの手前で差し替えるので、製品のコードは本物の URL を読むだけで、試験のための分岐を持たない。
// 本文の切り方（50 チャンクか本文の合計 4 MB の早い方）と向き・カーソルは、サーバーの読み出しと同じにする

const API = "https://api.example.com";
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";

type Chunk = { seq: number; file_id: string; offset: number; length: number; read_at: string; gap: boolean; gap_reason: string | null; body: string | null };
type Row = Record<string, unknown>;

export type LocalWorld = {
  chunks: Chunk[];
  // session のほかの会話のチャンク（会話の ID ごと。別の PC の同じ ID の会話を分けるときは「マシンの ID/会話の ID」ごと）。無い会話は chunks を返す
  chunksOf: Record<string, Chunk[]>;
  session: Row | null;
  machine: Row;
  // session のほかに local_sessions.list が返す行
  others: Row[];
  // ほかの操作の名前ごとの結果（R2・R14 のページが読む分）。関数なら、入力の要素ごとに呼んで結果を作る。Promise を返せば、決まるまで返事を待たせる
  replies: Record<string, unknown>;
  // 呼ばれた操作の記録（名前と入力）
  calls: { name: string; item: Row }[];
  // 応答の時刻（ミリ秒）の記録。local_messages.list を返した時刻
  repliedAt: number[];
};

const PAGE_BYTES = 4 * 1024 * 1024;

export function sessionRow(over: Row = {}): Row {
  return {
    machine_id: MACHINE,
    container_id: "dev-0",
    place: { name: "dev-0" },
    place_state: "running",
    session_id: "organizer-1",
    agent_id: null,
    parent_file_id: null,
    tool_use_id: null,
    name: "acme-organizer",
    role: "organizer",
    started_at: "2026-01-02T00:00:00.000Z",
    last_chunk_at: "2026-01-02T00:00:00.000Z",
    status: null,
    status_received_at: null,
    open_questions: [],
    state: { kind: "waiting", at: new Date().toISOString() },
    continues: null,
    ndf_version: null,
    commands: null,
    ...over,
  };
}

export function machineRow(over: Row = {}): Row {
  return {
    machine_id: MACHINE,
    name: "acme-pc",
    state: "online",
    last_heartbeat_at: new Date().toISOString(),
    key_storage: "secure_enclave",
    collector_state: "not_used",
    suspended_reason: null,
    runtime_version: "0.1.0",
    clock_skew_seconds: 0,
    response_unverified_at: null,
    paused: false,
    runtime_outdated: false,
    cloud_tokens: true,
    cloud_setup: true,
    handoff: true,
    session_move: false,
    secret_check: false,
    settings_backup: false,
    session_carry: true,
    min_runtime_version: "0.1.0",
    quota_state: "none",
    stored_bytes_30d: 1048576,
    max_stored_bytes: 1073741824,
    places: [],
    enabled_team_ids: null,
    containers: "ready",
    free_memory_bytes: null,
    storage_unmeasured: false,
    node_switch_problem: null,
    own_service: null,
    malformed_asks: [],
    terminals: null,
    stop: { supported: true, quit_supported: true, reported: null, wanted: null },
    detach: { supported: false, progress: null },
    container_concurrency: null,
    storage: null,
    reserve_missing: false,
    offline_reason: null,
    storage_alert: null,
    storage_silence: null,
    machine_concurrency: null,
    dev_container_input: true,
    input_images: true,
    input_cancel: false,
    editor_rename: false,
    pc_diagnosis: true,
    runtime_update: { available_version: null, supported: true, auto: true, state: null },
    ...over,
  };
}

type StopMark = { kind?: "rest" | "quit"; phase?: "stopping" | "stopped" | "starting"; generation?: number; sessions?: readonly string[] };

/** 休ませた PC の machines.list の stop。progress は止める途中の進み、wanted は PC がまだ受けていない指示 */
export const machineStop = (mark: StopMark, progress: Row | null = null, wanted: Row | null = null): Row => ({
  supported: true,
  quit_supported: true,
  reported: { mark: { kind: "rest", generation: 1, stopped_at: "2026-01-02T12:30:00.000Z", from: "front", sessions: [], phase: "stopped", left: [], ...mark }, progress, received_at: new Date().toISOString() },
  wanted,
});

export function newWorld(over: Partial<LocalWorld> = {}): LocalWorld {
  return { chunks: [], chunksOf: {}, session: sessionRow(), machine: machineRow(), others: [], replies: {}, calls: [], repliedAt: [], ...over };
}

export const humanLine = (n: number, pad = ""): string =>
  JSON.stringify({ type: "user", uuid: `u-${n}`, timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: `発言 ${n}${pad}` } });

// 会話ログの ID の続きのオフセットと、続きの連番で、チャンクを 1 つ世界の末尾へ足す
function pushChunk(world: LocalWorld, fileId: string, part: Pick<Chunk, "length" | "gap" | "gap_reason" | "body">): void {
  const last = [...world.chunks].reverse().find((c) => c.file_id === fileId);
  world.chunks.push({
    seq: (world.chunks.at(-1)?.seq ?? 1000) + 1,
    file_id: fileId,
    offset: last === undefined ? 0 : last.offset + last.length,
    length: part.length,
    read_at: "2026-01-02T00:00:00.000Z",
    gap: part.gap,
    gap_reason: part.gap_reason,
    body: part.body,
  });
}

// 行の並びを、1 行 1 チャンクにして世界の末尾へ足す。連番は続け、オフセットは同じ会話ログの ID の続きにする
export function pushLines(world: LocalWorld, lines: readonly string[], fileId = "0123456789abcdef-0"): void {
  const encoder = new TextEncoder();
  for (const line of lines) pushBytes(world, encoder.encode(`${line}\n`), fileId);
}

// 任意のバイト列を 1 つのチャンクとして足す（行を複数のチャンクに分ける試験に使う）
export function pushBytes(world: LocalWorld, bytes: Uint8Array, fileId = "0123456789abcdef-0"): void {
  pushChunk(world, fileId, { length: bytes.length, gap: false, gap_reason: null, body: Buffer.from(bytes).toString("base64") });
}

export function pushGap(world: LocalWorld, reason: "missing" | "paused", length = 100, fileId = "0123456789abcdef-0"): void {
  pushChunk(world, fileId, { length, gap: true, gap_reason: reason, body: null });
}

// 向きとカーソルに従い、limit（無ければ 50）チャンクか本文の合計 4 MB の早い方で切って返す
function pageOf(source: readonly Chunk[], item: Row): { ok: true; items: Chunk[]; next_cursor: string | null } {
  const older = item["direction"] === "older";
  const cursor = typeof item["cursor"] === "string" ? Number(item["cursor"]) : null;
  const limit = Math.min(typeof item["limit"] === "number" ? item["limit"] : 50, 50);
  const pool = older ? (cursor === null ? [...source] : source.filter((c) => c.seq < cursor)) : cursor === null ? [...source] : source.filter((c) => c.seq > cursor);
  const ordered = older ? [...pool].reverse() : pool;
  const items: Chunk[] = [];
  let bytes = 0;
  for (const chunk of ordered) {
    const size = chunk.body === null ? 0 : Math.floor((chunk.body.length * 3) / 4);
    if (items.length >= limit || (items.length > 0 && bytes + size > PAGE_BYTES)) break;
    items.push(chunk);
    bytes += size;
  }
  const more = items.length < ordered.length;
  const sorted = older ? [...items].reverse() : items;
  const edge = older ? sorted[0] : sorted.at(-1);
  return { ok: true, items: sorted, next_cursor: more && edge !== undefined ? String(edge.seq) : null };
}

// setting_plans.list も受け持ち、既定を「案なし」にする。契約の見本へ渡すと、会話の末尾に案のカードが出て、末尾へ送る途中で
// チェックボックスが上に固定したリンクに一部隠れ、その間に当たったアクセシビリティの検査だけが落ちる。案を見るテストは world.replies で渡す
const LOCAL_OPERATIONS: readonly string[] = ["machines.list", "local_sessions.list", "local_messages.list", "local_inputs.list", "session_containers.list", "session_secrets.list", "session_clouds.list", "session_handoffs.list", "setting_plans.list", "setting_changes.list"];

export const listOf = (items: readonly unknown[]) => ({ ok: true, items, next_cursor: null });

// local_sessions.list の state の絞り込みを API と同じく当てる。セッションのコンテナがあればその状態、無ければ置き場の状態で、止まったか消えたかを決める
function inState(rows: readonly Row[], state: unknown, world: LocalWorld): Row[] {
  if (state !== "active" && state !== "ended") return [...rows];
  const reply = world.replies["session_containers.list"] as { items?: Row[] } | undefined;
  const containers = new Map((reply?.items ?? []).map((c) => [`${String(c["machine_id"])}/${String(c["session_id"])}`, c]));
  const ended = (row: Row): boolean => {
    const container = containers.get(`${String(row["machine_id"])}/${String(row["container_id"])}`);
    if (container !== undefined) return STOPPED_CONTAINER_STATES.some((state) => state === container["state"]);
    return row["place_state"] === "stopped" || row["place_state"] === "removed";
  };
  return rows.filter((row) => ended(row) === (state === "ended"));
}

/** 1 つの操作に答える。入力の件数だけ結果を並べ、受け持たない操作は null を返す。フロントの全体を jsdom に描く単体テスト（apps/web/test/support/whole-app.tsx）も使う */
export async function answerLocal(world: LocalWorld, name: string, items: readonly Row[]): Promise<unknown[] | null> {
  if (!(LOCAL_OPERATIONS.includes(name) || name in world.replies)) return null;
  world.calls.push({ name, item: items[0] ?? {} });
  const resultOf = (one: Row): unknown => {
    // 関数の結果は、入力の要素ごとに作る（session_queues.list のように、要素ごとに違う行を返す操作）
    if (name in world.replies) {
      const reply = world.replies[name];
      return typeof reply === "function" ? (reply as (item: Row) => unknown)(one) : reply;
    }
    if (name === "machines.list") return listOf([world.machine]);
    if (name === "local_sessions.list") {
      if (world.session === null) return { ok: false, status: 404, reason: "not_found" };
      return listOf(one["session_id"] === undefined ? inState([world.session, ...world.others], one["state"], world) : [[world.session, ...world.others].find((row) => row["session_id"] === one["session_id"] && row["machine_id"] === one["machine_id"]) ?? world.others.find((row) => row["session_id"] === one["session_id"]) ?? world.session]);
    }
    if (name !== "local_messages.list") return listOf([]);
    world.repliedAt.push(Date.now());
    return pageOf(world.chunksOf[`${String(one["machine_id"])}/${String(one["session_id"])}`] ?? world.chunksOf[String(one["session_id"])] ?? world.chunks, one);
  };
  return Promise.all(items.map(resultOf));
}

// stubNetwork の後で呼ぶ（後から足した差し替えが先に当たり、ほかの経路は先の差し替えへ渡す）
export async function serveLocal(page: Page, world: LocalWorld): Promise<void> {
  await page.route(`${API}/v1/**`, async (route: Route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.fallback();
    // /v1/<資源>/<操作> が操作の名前 <資源>.<操作> に当たる
    const name = new URL(req.url()).pathname.replace(/^\/v1\//, "").replace("/", ".");
    const json = await answerLocal(world, name, JSON.parse(req.postData() ?? "[]") as Row[]);
    if (json === null) return route.fallback();
    const origin = req.headers()["origin"] ?? "*";
    return route.fulfill({ status: 200, headers: { "access-control-allow-origin": origin, "access-control-allow-headers": "authorization, content-type" }, json });
  });
}

/** 次の読み直し（5 秒ごと）を待たずに、差し替えた行を受け取らせる。ページが見える状態へ戻ったときと同じ読み出し */
export const receive = (page: Page) => page.evaluate(() => void document.dispatchEvent(new Event("visibilitychange")));

/** 間隔ごとの読み直しを待たずに、ページの時計を進めて、check が通るまで見る。ページを開く前に page.clock.install() を呼んでおく */
export const untilReread = (page: Page, check: () => Promise<void>) =>
  expect(async () => {
    await page.clock.fastForward(5_000);
    await check();
  }).toPass({ timeout: 15_000 });

export const urlOf = (): string => `/m/${MACHINE}/c/dev-0/sessions/organizer-1`;
