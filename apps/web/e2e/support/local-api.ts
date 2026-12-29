import { OPERATIONS } from "@nd-factory/contracts/operations";
import type { MachineInput, SessionMessageRequest } from "@nd-factory/contracts/machine-endpoint";
import { type RowCodec, writeRow } from "@nd-factory/contracts/row-codec";
import { chunkCodec, type ChunkRow, localSessionCodec, type LocalSessionRow, machineCodec, type MachineRow, sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { seatCodec, type SeatRow } from "@nd-factory/contracts/rows/teams";
import { cognitoSubjectKey, type CognitoSubjectRow } from "@nd-factory/contracts/rows/users";
import type { Page } from "@playwright/test";
import { CREATED_AT, USER_ID } from "./network.ts";

// 手元の会話の操作を、本物の API の振り分けとハンドラーで返す道具。表だけを偽の表にする（DynamoDB を呼ばない）。
// apps/* どうしは import せず、フロントは core の残りの部品を import しないので、nd-runtime.ts と同じくファイルをパスで読む

const API = "https://api.example.com";
const OPERATIONS_SERVED: readonly string[] = ["local_sessions.list", "local_messages.list", "local_inputs.list", "local_inputs.create", "local_input_images.create"];
const INCARNATION = "5b9e2c4a-7d1f-4e3b-8a6c-0f2d4e6a8b1c";
const SUB = "example-user-sub";
const FILE_ID = "0123456789abcdef-0";

type Writes = readonly unknown[];
type Db = { transactWrite(items: Writes): Promise<unknown> };
type Table = { db: Db; seed(table: string, row: unknown): void };
type Routes = {
  inputsList(db: Db, machineId: string, body: unknown, nowMs: number, images: boolean): Promise<{ inputs: MachineInput[] } | null>;
  inputResultsCreate(db: Db, machineId: string, body: unknown, nowMs: number): Promise<{ writes: Writes; results: readonly string[]; ended: readonly unknown[] } | null>;
  hasInputs(db: Db, machineId: string, nowMs: number): Promise<boolean>;
  sessionMessageCreate(db: Db, machine: { machine_id: string; user_id: string }, request: SessionMessageRequest, clock: unknown): Promise<{ result: object; writes: Writes }>;
  removeInputImages(ended: readonly unknown[]): Promise<void>;
};
type Dispatch = (call: unknown, deps: unknown) => Promise<{ kind: string; items?: unknown[] }>;

const load = async <T>(path: string): Promise<T> => (await import(new URL(`../../../../${path}`, import.meta.url).href)) as T;

export type LocalApi = {
  /** マシンの行を置く */
  addMachine(machineId: string, name: string): void;
  /** 保存された会話を 1 つ置く。行の並びは 1 つのチャンクにする */
  addSession(session: Pick<LocalSessionRow, "machine_id" | "container_id" | "session_id" | "name"> & Partial<LocalSessionRow>, lines: readonly string[]): void;
  /** 持ち主の席のあるチームのセッションのコンテナの行を置く */
  addContainer(row: Pick<SessionContainerRow, "machine_id" | "session_id" | "short_id" | "name" | "repository" | "state"> & Partial<SessionContainerRow>): void;
  /** 本物の nd ランタイムからの、入力と別のセッションへの指示の要求に答える。ほかの経路は null */
  answerMachine(machineId: string, route: string, body: unknown): Promise<object | null>;
  /** 画像の一時置き場にある画像 */
  images: ReadonlyMap<string, StoredImage>;
  /** nd ランタイムの代わりに、渡す入力を受け取り、渡し終えたと返す */
  deliver(machineId: string): Promise<MachineInput[]>;
};

type StoredImage = { type: string; sha256: string; body: Buffer };
/** 画像の一時置き場の代わりの送り先 */
const BUCKET = "https://amzn-s3-demo-bucket.s3.us-west-2.amazonaws.com/";

// multipart/form-data の本文を、欄の名前で引けるように読む
const formOf = (contentType: string, body: Buffer): Promise<FormData> => new Response(new Uint8Array(body), { headers: { "content-type": contentType } }).formData();

// ブラウザーが直に送る画像を受ける、偽の一時置き場。本物と同じく、条件に入れた種類と大きさに合う画像だけを置く
async function serveImages(page: Page) {
  const images = new Map<string, StoredImage>();
  await page.route(BUCKET, async (route) => {
    const req = route.request();
    const form = await formOf(req.headers()["content-type"] ?? "", req.postDataBuffer() ?? Buffer.alloc(0));
    const file = form.get("file") as File;
    const ok = String(file.size) === form.get("bytes") && [...form.keys()].at(-1) === "file";
    if (ok) images.set(String(form.get("key")), { type: String(form.get("Content-Type")), sha256: String(form.get("sha256")), body: Buffer.from(await file.arrayBuffer()) });
    await route.fulfill({ status: ok ? 204 : 403, headers: { "access-control-allow-origin": req.headers()["origin"] ?? "*" } });
  });
  const store = {
    uploadTarget: async (key: string, { type, bytes, sha256 }: { type: string; bytes: number; sha256: string }) => ({ url: BUCKET, fields: { key, "Content-Type": type, bytes: String(bytes), sha256 } }),
    downloadUrl: async (key: string) => `${BUCKET}${key}`,
    find: async (key: string) => {
      const image = images.get(key);
      return image === undefined ? null : { type: image.type, bytes: image.body.length, sha256: image.sha256 };
    },
    remove: async (key: string) => void images.delete(key),
  };
  return { images, store };
}

/** stubNetwork の後で呼ぶ */
export async function serveLocalApi(page: Page): Promise<LocalApi> {
  const { fakeTable } = await load<{ fakeTable: () => Table }>("packages/core/test/fakes/table.ts");
  const { dispatch } = await load<{ dispatch: Dispatch }>("packages/core/src/dispatch/dispatch.ts");
  const { createClock } = await load<{ createClock: () => unknown }>("packages/core/src/clock.ts");
  const { createLogger } = await load<{ createLogger: (context: unknown, write: () => void) => unknown }>("packages/core/src/log.ts");
  const local = await load<{ createLocalHandlers: (deps: object) => unknown; createLocalMachineRoutes: (deps: object) => Routes; localTargetOf: (op: unknown) => unknown }>("apps/api/src/modules/local/index.ts");

  const table = fakeTable();
  const { images, store } = await serveImages(page);
  const clock = createClock();
  const deps = {
    operations: OPERATIONS,
    handlers: local.createLocalHandlers({ images: store }),
    scope: { seatsOf: async () => [], childOf: async () => null, projectsOfTeams: async () => [], projectOfTarget: async (op: unknown) => local.localTargetOf(op), laneOf: async () => [], transferTargetOf: async () => null, isHumanOnlyItem: async () => false, isMissionClosedItem: async () => true },
    // 主体は呼び出しに載せて渡すので、token は照らさない
    auth: { cognito: null, signingKey: null, webhookSecret: null, clock, readers: { sessionRevocation: async () => null } },
    db: table.db,
    clock,
    log: createLogger({ request_id: "req-e2e", fn: "e2e", endpoint: "user" }, () => {}),
  };
  const put = <Row>(codec: RowCodec<Row>, row: Row): void => table.seed("local", writeRow(codec, row));
  // 書き込みの要求元の照らしが読む、ログインと利用者の対応の行
  table.seed("users", { ...cognitoSubjectKey({ cognito_sub: SUB } as CognitoSubjectRow), user_id: USER_ID, bound_auth_time: CREATED_AT });
  const now = (): string => new Date().toISOString();
  const alive = (): number => Math.floor(Date.now() / 1000) + 30 * 86_400;

  await page.route(`${API}/v1/**`, async (route) => {
    const req = route.request();
    const operation = new URL(req.url()).pathname.replace(/^\/v1\//, "").replace("/", ".");
    if (req.method() !== "POST" || !OPERATIONS_SERVED.includes(operation)) return route.fallback();
    const principal = { kind: "human", userId: USER_ID, cognitoSub: SUB, sessionId: "e2e-jti", boundAuthTime: CREATED_AT, authTime: 1 };
    const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal, items: JSON.parse(req.postData() ?? "[]") as unknown[], requestId: "req-e2e", remainingMs: () => 10_000 }, deps);
    if (result.items === undefined) throw new Error(`振り分けが断った: ${operation} ${JSON.stringify(result)}`);
    return route.fulfill({ status: 200, headers: { "access-control-allow-origin": req.headers()["origin"] ?? "*" }, json: result.items });
  });

  const routes = local.createLocalMachineRoutes({ images: store });
  return {
    images,
    addMachine(machineId, name) {
      put<MachineRow>(machineCodec, {
        schema_version: 1,
        version: 1,
        incarnation: INCARNATION,
        user_id: USER_ID,
        machine_id: machineId as MachineRow["machine_id"],
        name,
        fingerprint: "SHA256:acme-fingerprint-0123456789abcdef",
        token_sha256: { current: "a".repeat(64), retired: [] },
        recent_jtis: [],
        state: "online",
        last_heartbeat_at: now(),
        // 開発コンテナの会話への送信と回答を、持ち主が PC で許している
        dev_container_input: true,
        runtime_features: ["images"],
        created_at: now(),
      });
    },
    addSession(session, lines) {
      const at = now();
      const body = new TextEncoder().encode(lines.map((line) => `${line}\n`).join(""));
      put<LocalSessionRow>(localSessionCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, role: "organizer", started_at: at, files: {}, next_seq: 0, last_chunk_at: at, expire_at: alive(), ...session });
      const { machine_id, container_id, session_id } = session;
      put<ChunkRow>(chunkCodec, { schema_version: 1, incarnation: INCARNATION, machine_id, container_id, session_id, seq: Date.now(), file_id: FILE_ID, offset: 0, length: body.length, sha256: "b".repeat(64), read_at: at, received_at: at, gap: false, body, expire_at: alive() });
    },
    addContainer(row) {
      const at = now();
      const team_id = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
      table.seed("teams", writeRow(seatCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, team_id, user_id: USER_ID, role: "owner", added_at: at } as SeatRow));
      put<SessionContainerRow>(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a101", team_id, branch: null, step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: at, updated_at: at, ...row });
    },
    async answerMachine(machineId, route, body) {
      const nowMs = Date.now();
      switch (route) {
        case "heartbeats/create":
          return (await routes.hasInputs(table.db, machineId, nowMs)) ? { has_inputs: true } : {};
        case "local_inputs/list":
          return await routes.inputsList(table.db, machineId, body, nowMs, false);
        case "local_input_results/create": {
          const recorded = await routes.inputResultsCreate(table.db, machineId, body, nowMs);
          if (recorded === null) return null;
          if (recorded.writes.length > 0) await table.db.transactWrite(recorded.writes);
          return { results: recorded.results };
        }
        case "session_messages/create": {
          const { result, writes } = await routes.sessionMessageCreate(table.db, { machine_id: machineId, user_id: USER_ID }, body as SessionMessageRequest, clock);
          if (writes.length > 0) await table.db.transactWrite(writes);
          return { result };
        }
        default:
          return null;
      }
    },
    async deliver(machineId) {
      const inputs = (await routes.inputsList(table.db, machineId, { messages: true }, Date.now(), true))?.inputs ?? [];
      for (const state of ["claimed", "delivered"] as const) {
        const recorded = await routes.inputResultsCreate(table.db, machineId, { results: inputs.map(({ input_id }) => ({ input_id, state })) }, Date.now());
        if (inputs.length > 0 && recorded === null) throw new Error("入力の結果の形が違う");
        if (recorded !== null && recorded.writes.length > 0) await table.db.transactWrite(recorded.writes);
        if (recorded !== null) await routes.removeInputImages(recorded.ended);
      }
      return inputs;
    },
  };
}
