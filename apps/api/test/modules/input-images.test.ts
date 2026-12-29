import { S3Client } from "@aws-sdk/client-s3";
import { type OperationName, OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type InputImage, localInputWithImagesCodec, localSessionCodec, machineCodec, type LocalSessionRow, type MachineRow, sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { createImageStore } from "../../src/modules/local/input-images.ts";
import { createLocalHandlers, localTargetOf } from "../../src/modules/local/index.ts";
import { isMissionClosedItem } from "../../src/modules/local/missions.ts";
import { fakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { fakeImageStore, type Stored } from "./image-store-fake.ts";
import * as mh from "./machine-harness.ts";

// 会話の文に添える画像（docs/nd-factory/detail/machine-messages.md の「会話の文に画像を添える」）。一時置き場は、手元の Map で代える

const id = <K extends string>(kind: K, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as `${K}_${string}`;
const OWNER = id("usr", 1);
const OTHER = id("usr", 2);
const MCH = id("mch", 1);
const NOW = Date.parse("2026-12-11T03:04:05.000Z");
const BOUND_AT = "2026-12-11T03:00:00.000Z";
const SUBS = { [OWNER]: "acme-sub-1", [OTHER]: "acme-sub-2" };
const PNG = { type: "image/png", bytes: 1_234, sha256: "a".repeat(64) } as const;
const SESSION = { machine_id: MCH, container_id: "dev-0", session_id: "organizer-1" };

const human = (userId: typeof OWNER): Principal => ({ kind: "human", userId, cognitoSub: SUBS[userId]!, sessionId: "acme-jti-1", boundAuthTime: BOUND_AT, authTime: 1 });
const agent: Principal = { kind: "delegation", userId: OWNER, delegationId: id("dlg", 30), scope: { operations: "read", projectIds: [id("prj", 5)], localMachines: true }, clientName: "acme-agent" };

function world(machine: Partial<MachineRow> = {}, session: Partial<LocalSessionRow> = {}) {
  const table = fakeTable();
  const images = fakeImageStore();
  for (const [user_id, cognito_sub] of Object.entries(SUBS)) table.seed("users", { pk: `COGNITO#${cognito_sub}`, sk: "COGNITO", schema_version: 1, version: 1, cognito_sub, user_id, bound_auth_time: BOUND_AT });
  const incarnation = mh.INCARNATION;
  table.seed(
    "local",
    writeRow(machineCodec, { schema_version: 1, version: 1, incarnation, user_id: OWNER, machine_id: MCH, name: "acme-pc", fingerprint: "SHA256:acme-fingerprint-0123456789abcdef", token_sha256: { current: "a".repeat(64), retired: [] }, recent_jtis: [], state: "online", runtime_version: "2026.1217.1", runtime_features: ["images"], dev_container_input: true, created_at: BOUND_AT, ...machine }),
  );
  table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation, ...SESSION, name: "acme-organizer", role: "organizer", started_at: BOUND_AT, files: {}, next_seq: 0, last_chunk_at: BOUND_AT, expire_at: Math.floor(NOW / 1000) + 86_400, ...session }));
  const clock = createClock(() => NOW);
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers: createLocalHandlers({ images: images.store }),
    scope: { seatsOf: async () => [], childOf: async () => null, projectsOfTeams: async () => [], projectOfTarget: async (op) => localTargetOf(op), laneOf: async () => [], transferTargetOf: async () => null, isHumanOnlyItem: async () => false, isMissionClosedItem: (op, item, userId) => isMissionClosedItem(table.db, op.name as OperationName, item, userId) },
    auth: { cognito: null, webhookSecret: null, clock, readers: { userOfSubject: async () => null, sessionRevocation: async () => null, cognitoIdentity: async () => null, delegation: async () => null, touchDelegation: async () => {}, machine: async () => null, mission: async () => null, connectedSession: async () => null } },
    db: table.db,
    clock,
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}),
  };
  let keys = 0;
  const key = () => `0190a0b0-0000-7000-8000-${String((keys += 1)).padStart(12, "0")}`;
  const send = async (operation: string, item: Record<string, unknown>, principal: Principal = human(OWNER)): Promise<Record<string, unknown>> => {
    const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal, items: [item], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    return (result.kind === "items" ? result.items[0] : result) as unknown as Record<string, unknown>;
  };
  const askUpload = (asked: readonly object[], principal?: Principal) => send("local_input_images.create", { ...SESSION, images: asked, idempotency_key: key() }, principal);
  /** 送り先を求めて、画像を置く */
  const upload = async (facts: Stored = PNG): Promise<string> => {
    const { item } = (await askUpload([PNG])) as { item: { images: { image_id: string }[] } };
    const imageId = item.images[0]!.image_id;
    images.objects.set(`${MCH}/${imageId}`, facts);
    return imageId;
  };
  const create = (over: Record<string, unknown>, principal?: Principal) => send("local_inputs.create", { ...SESSION, question_id: null, answers: ["これを見て"], idempotency_key: key(), ...over }, principal);
  const inputRows = () => table.rows("local").filter((row) => String(row["sk"]).startsWith("INPUT#"));
  return { table, images, send, askUpload, upload, create, inputRows };
}

describe("local_input_images.create", () => {
  it("ミッションの証明でも送り先を求められ、画像を添えた文に送り元のセッションの印が付く", async () => {
    const w = world();
    const sessionId = id("ses", 7);
    const ai: Principal = { kind: "mission", userId: OWNER, sessionId };
    w.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: mh.INCARNATION, machine_id: MCH, session_id: sessionId, short_id: 7, project_id: id("prj", 5), team_id: id("team", 6), repository: "acme/ndf-home", branch: null, consultation: { theme_id: id("thm", 8), web: true, mission: true }, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: BOUND_AT, updated_at: BOUND_AT }));
    const { item } = (await w.askUpload([PNG], ai)) as { item: { images: { image_id: string }[] } };
    const image = item.images[0]!.image_id;
    w.images.objects.set(`${MCH}/${image}`, PNG);
    expect(await w.create({ images: [image] }, ai)).toMatchObject({ ok: true });
    expect(w.inputRows()).toMatchObject([{ images: [{ image_id: image }], origin: "session_message", from_session: { session_id: sessionId, short_id: 7 } }]);
  });

  it("画像ごとに、マシンの下のキーで 5 分の送り先を返す。操作の記録に送り先を残さない", async () => {
    const w = world();
    const made = (await w.askUpload([PNG, { ...PNG, type: "image/webp" }])) as { item: { images: { image_id: string; url: string; fields: unknown; expires_at: string }[] } };
    expect(made.item.images).toHaveLength(2);
    for (const [i, image] of made.item.images.entries()) {
      const key = `${MCH}/${image.image_id}`;
      expect(image).toMatchObject({ url: "https://example.com/images", fields: [{ name: "key", value: key }], expires_at: new Date(NOW + 300_000).toISOString() });
      expect(w.images.asked[i]).toEqual({ key, facts: i === 0 ? PNG : { ...PNG, type: "image/webp" } });
    }
    expect(JSON.stringify(w.table.rows("audit"))).toContain("local_input_images.create");
    expect(JSON.stringify(w.table.rows("audit"))).not.toContain("example.com");
  });

  it("種類・1 枚の大きさ・枚数・合計の上限を外れたら 400 で、送り先を作らない", async () => {
    const w = world();
    const MB = 1024 * 1024;
    const bad = [[{ ...PNG, type: "image/svg+xml" }], [{ ...PNG, bytes: 5 * MB + 1 }], Array.from({ length: 6 }, () => PNG), Array.from({ length: 5 }, () => ({ ...PNG, bytes: 5 * MB })), []];
    for (const images of bad) expect(await w.askUpload(images)).toMatchObject({ ok: false, status: 400 });
    expect(w.images.asked).toEqual([]);
  });

  it("ほかの人は 404、本人の委任は 403 human_only、読むだけの会話と、送信を許していない開発コンテナと、画像を受け取れない版のマシンは断る", async () => {
    const w = world();
    expect(await w.askUpload([PNG], human(OTHER))).toMatchObject({ ok: false, status: 404 });
    expect(await w.askUpload([PNG], agent)).toMatchObject({ status: 403, reason: "human_only" });
    expect(await world({}, { role: "conductor" }).askUpload([PNG])).toMatchObject({ status: 403, reason: "local_readonly" });
    expect(await world({ dev_container_input: false }).askUpload([PNG])).toMatchObject({ status: 409, reason: "local_machine_read_only" });
    expect(await world({ runtime_features: [] }).askUpload([PNG])).toMatchObject({ status: 409, reason: "images_unsupported" });
    expect(w.images.asked).toEqual([]);
  });
});

describe("画像を添えた会話の文", () => {
  it("置いた画像を文と一緒に送れる。画像だけでも送れ、一覧に画像の ID・種類・大きさが出る", async () => {
    const w = world();
    const [first, second] = [await w.upload(), await w.upload()];
    expect(await w.create({ images: [first] })).toMatchObject({ ok: true });
    expect(await w.create({ answers: [], images: [second] })).toMatchObject({ ok: true });
    expect(w.inputRows().map((row) => [row["schema_version"], (row["images"] as unknown[]).length])).toEqual([[2, 1], [2, 1]]);
    const { items } = (await w.send("local_inputs.list", SESSION)) as { items: { images: unknown }[] };
    expect(items.map((item) => item.images)).toEqual([first, second].map((image_id) => [{ image_id, type: PNG.type, bytes: PNG.bytes }]));
  });

  it("画像の無い文の行は、前の API が読める版 1 のまま書く", async () => {
    const w = world();
    expect(await w.create({})).toMatchObject({ ok: true });
    expect(w.inputRows()).toMatchObject([{ schema_version: 1 }]);
  });

  it("置いていない画像・ほかの入力が使った画像・同じ画像の 2 回は 409 image_mismatch で、入力を作らない", async () => {
    const w = world();
    const used = await w.upload();
    await w.create({ images: [used] });
    const fresh = await w.upload();
    for (const images of [[id("img", 9)], [used], [fresh, fresh], [fresh, id("img", 9)]]) expect(await w.create({ images })).toMatchObject({ ok: false, status: 409, reason: "image_mismatch" });
    expect(w.inputRows()).toHaveLength(1);
  });

  it("文も画像も無い送信と、問いへの答えに添えた画像と、空の答えは 400", async () => {
    const w = world({}, { open_questions: [`${"0123456789abcdef".repeat(2)}-1767398280000`] });
    const question_id = `${"0123456789abcdef".repeat(2)}-1767398280000`;
    const image = await w.upload();
    for (const over of [{ answers: [] }, { question_id, images: [image] }, { question_id, answers: [] }]) expect(await w.create(over)).toMatchObject({ ok: false, status: 400 });
    expect(w.inputRows()).toEqual([]);
  });

  it("画像を受け取れない版のマシンへは、画像を添えた文だけを 409 images_unsupported で断る", async () => {
    const w = world({ runtime_features: [] });
    expect(await w.create({ images: [id("img", 1)] })).toMatchObject({ status: 409, reason: "images_unsupported" });
    expect(await w.create({})).toMatchObject({ ok: true });
  });

  it("渡す前に取り下げると、一時置き場の画像が消える。渡し始めた後に断られたら残す", async () => {
    const w = world();
    const withdraw = (item: Record<string, unknown>) => w.send("local_inputs.withdraw", { machine_id: MCH, input_id: (item["item"] as { input_id: string }).input_id });
    const gone = await w.create({ images: [await w.upload()] });
    expect(await withdraw(gone)).toMatchObject({ ok: true });
    expect(w.images.objects.size).toBe(0);
    const claimed = await w.create({ images: [await w.upload()] });
    const row = w.inputRows().find((r) => r["state"] === "pending")!;
    w.table.seed("local", { ...row, state: "claimed" } as never);
    expect(await withdraw(claimed)).toMatchObject({ status: 409, reason: "already_delivered" });
    expect(w.images.objects.size).toBe(1);
  });
});

describe("画像を添えた文の受け渡し（エンドポイント machine）", () => {
  const INPUT = id("inp", 1);
  const IMAGE: InputImage = { image_id: id("img", 1), ...PNG };
  const KEY = `${mh.MCH}/${IMAGE.image_id}`;
  async function online() {
    const images = fakeImageStore();
    const e = await mh.newEnv({ local: { images: images.store } });
    let { token, nonce } = await mh.register(e);
    images.objects.set(KEY, PNG);
    e.table.seed(
      "local",
      writeRow(localInputWithImagesCodec, { schema_version: 2, version: 1, incarnation: mh.INCARNATION, machine_id: mh.MCH, input_id: INPUT, container_id: "dev-0", session_id: "organizer-1", question_id: null, answers: ["これを見て"], images: [IMAGE], state: "pending", created_at: new Date(mh.NOW).toISOString(), expire_at: Math.floor(mh.NOW / 1000) + 86_400 }),
    );
    const step = async (path: string, body: unknown, features = "images") => {
      const response = await mh.send(e, { path: `/v1/machine/${path}`, token, nonce, body, features, version: "2026.1217.1" });
      nonce = mh.serverNonceOf(response) || nonce;
      const parsed = mh.bodyOf(response);
      token = typeof parsed["token"] === "string" ? parsed["token"] : token;
      return parsed;
    };
    const report = (state: string) => step("local_input_results/create", { results: [{ input_id: INPUT, state }] });
    return { images, step, report };
  }

  it("画像を受け取れる nd ランタイムにだけ、期限付きの取り出し先を付けて返す。受け取れない版には、文だけを渡さずに待たせる", async () => {
    const s = await online();
    expect(await s.step("local_inputs/list", { messages: true }, "consultation")).toMatchObject({ inputs: [] });
    expect(await s.step("local_inputs/list", { messages: true })).toMatchObject({ inputs: [{ input_id: INPUT, answers: ["これを見て"], images: [{ ...IMAGE, url: `https://example.com/images/${KEY}?signed` }] }] });
  });

  it.each(["delivered", "failed"])("渡した結果（%s）を記すと、一時置き場の画像が消える。渡し始めただけでは残る", async (state) => {
    const s = await online();
    expect(await s.report("claimed")).toMatchObject({ results: ["recorded"] });
    expect(s.images.objects.size).toBe(1);
    expect(await s.report(state)).toMatchObject({ results: ["recorded"] });
    expect(s.images.objects.size).toBe(0);
  });

  it("画像を消せなくても、渡した結果は記す", async () => {
    const s = await online();
    s.images.store.remove = () => Promise.reject(new Error("消せない"));
    await s.report("claimed");
    expect(await s.report("delivered")).toMatchObject({ results: ["recorded"] });
  });
});

describe("createImageStore（S3 の署名）", () => {
  const client = new S3Client({ region: "us-west-2", credentials: { accessKeyId: "example", secretAccessKey: "example" } });
  const store = createImageStore(client, "amzn-s3-demo-bucket");

  it("送り先は、キー・種類・SHA-256 と、ちょうどの大きさを条件に持ち、5 分で切れる", async () => {
    const before = Date.now();
    const { url, fields } = await store.uploadTarget("acme/image", PNG);
    expect(url).toContain("amzn-s3-demo-bucket");
    expect(fields).toMatchObject({ key: "acme/image", "Content-Type": PNG.type, "x-amz-meta-sha256": PNG.sha256 });
    const policy = JSON.parse(Buffer.from(fields["Policy"]!, "base64").toString("utf8")) as { expiration: string; conditions: unknown[] };
    expect(policy.conditions).toEqual(expect.arrayContaining([["content-length-range", PNG.bytes, PNG.bytes], { key: "acme/image" }, { "Content-Type": PNG.type }, { "x-amz-meta-sha256": PNG.sha256 }]));
    expect(Math.abs(Date.parse(policy.expiration) - before - 300_000)).toBeLessThan(5_000);
  });

  it("写しは、種類と SHA-256 を付け直して、同じバケットの中へ作る", async () => {
    const sent: unknown[] = [];
    const recording = { send: async (command: { input: unknown }) => void sent.push(command.input) } as unknown as S3Client;
    await createImageStore(recording, "amzn-s3-demo-bucket").copy("acme/image", "held/acme/image", PNG);
    expect(sent).toEqual([{ Bucket: "amzn-s3-demo-bucket", Key: "held/acme/image", CopySource: "amzn-s3-demo-bucket/acme/image", MetadataDirective: "REPLACE", ContentType: PNG.type, Metadata: { sha256: PNG.sha256 } }]);
  });

  it("取り出し先は 10 分で切れる", async () => {
    expect(new URL(await store.downloadUrl("acme/image")).searchParams.get("X-Amz-Expires")).toBe("600");
  });
});
