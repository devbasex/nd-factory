import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Duplex, PassThrough, Readable } from "node:stream";
import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { CarryOmitted } from "@nd-factory/contracts/session-carry";
import { signReceivingKey } from "@nd-factory/core/receiving-key";
import { Decrypter, generateHybridIdentity, identityToRecipient } from "age-encryption";
import { calculateJwkThumbprint } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { createDeviceKey, loadSigner } from "../src/keystore.ts";
import { createCarryOmittedStore } from "../src/session-carry-omitted.ts";
import { CARRY_WAIT_FILE, readCarryWaits, writeCarryWaits } from "../src/session-carry-wait.ts";
import { sessionNames } from "../src/session-containers.ts";
import { CARRY_URL } from "./fixtures/machine-server.ts";
import type { Harness } from "./fixtures/run-harness.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";
import { MACHINE_ID } from "./support.ts";

// 停止の後に、再開用のコピーを暗号化して送る（docs/nd-factory/session-move.md の「コピーを作る時」）。まとめる処理の中身は session-carry.test.ts、
// 本物のコンテナの中で動くことは session-carry.integration.test.ts が受け持つ

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const SES_2 = "ses_01890a5d-ac96-774b-bcce-0000000000a2";
const PEER = "mch_01890a5d-ac96-774b-bcce-0000000000c1";
/** `run` を通すテストは、負荷の高い所で既定の 5 秒に収まらない */
const RUN_TIMEOUT_MS = 30_000;
/** 作業場所の中のファイルの名前。どこにも出てはならない */
const SECRET_NAME = "secret-plan.md";
/** 一時のコンテナが答える、分ごとの外したもの */
const OMITTED: { first: CarryOmitted[]; rest: CarryOmitted[] } = {
  first: [{ path: `web/${SECRET_NAME}`, bytes: 60_000_000, reason: "file_limit" }, { path: "web/.env", bytes: 12, reason: "ignored" }],
  rest: [{ path: "draft/old.bin", bytes: 9, reason: "part_limit" }],
};
const PLAIN = { first: "最初の分の中身", rest: "後の分の中身" };
const stopOf = (session_id = SES, generation = 1): SessionInstruction => ({ session_id, generation, kind: "stop", repository: "acme/web", branch: null, confirmed: null }) as unknown as SessionInstruction;
const carryOf = (session_id: string): string => sessionNames(session_id, MACHINE_ID).carry;

let h: Harness;
/** 動いている一時のコンテナ */
let carrying: Set<string>;
let dockerCalls: string[][];
/** 送り先が受けたもの（分の順）。`refusals` の数だけ先に断る */
let uploads: { readonly fields: string[]; readonly sealed: Uint8Array; readonly after: number }[];
let refusals: number;
/** 真の間、まとめる処理は、一時のコンテナが消えるまで終わらない */
let stuck: boolean;
let removed: () => void;

beforeEach(async () => {
  h = await createStridedHarness({ server: { interval: 2 } });
  [carrying, dockerCalls, uploads, refusals, stuck, removed] = [new Set(), [], [], 0, false, () => undefined];
  turn(true);
});
afterEach(async () => {
  await h.cleanup();
});

const turn = (on: boolean): void => {
  h.server.featureFlags = [{ name: "session_move", on }];
};
/** ほかの所有PC を 1 台登録し、その秘密鍵を返す。`swapped` なら、端末キーと合わない署名にする */
const addPeer = async ({ swapped = false } = {}): Promise<string> => {
  const identity = await generateHybridIdentity();
  const at = join(h.root, "peer");
  const jwk = await createDeviceKey("file", at);
  const signed_key = await signReceivingKey({ machineId: PEER, publicKey: await identityToRecipient(identity) }, jwk, loadSigner("file", at));
  h.server.receivingPeers.push({ machine_id: PEER, fingerprint: await calculateJwkThumbprint(swapped ? h.jwk : jwk, "sha256"), signed_key });
  return identity;
};
const open = async (identity: string, sealed: Uint8Array): Promise<string> => {
  const opening = new Decrypter();
  opening.addIdentity(identity);
  return await opening.decrypt(sealed, "text");
};

/** 止まったセッションのコンテナが 2 つある docker */
const docker: CommandRunner = async (args) => {
  dockerCalls.push([...args]);
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const name = String(args.at(-1));
  if (args[0] === "version") return ok("29.0.0");
  if (args[0] === "ps") return ok([SES, SES_2].map((id) => `${id} exited`).join("\n"));
  if (args[0] === "container" && args[1] === "inspect") {
    // 決めた操作が、一時のコンテナを確かめる
    if (name.endsWith("-carry")) return carrying.has(name) ? ok(`${name} ${MACHINE_ID} carry`) : { code: 1, stdout: "", stderr: "Error: No such container" };
    const id = [SES, SES_2].find((one) => name === sessionNames(one, MACHINE_ID).container);
    if (id === undefined) return { code: 1, stdout: "", stderr: "Error: No such container" };
    // 決めた操作が、消す相手を確かめる
    if (args.includes("--format")) return ok(`${name} ${MACHINE_ID} session`);
    return ok(JSON.stringify([{ Config: { Labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.session": id } }, State: { Running: false }, Image: "sha256:made", HostConfig: {} }]));
  }
  if (args[0] === "volume" && args[1] === "inspect") return { code: 1, stdout: "", stderr: "Error: no such volume" };
  if (args[0] === "run" && args.includes("--detach")) carrying.add(String(args[args.indexOf("--name") + 1]));
  if (args[0] === "rm") {
    carrying.delete(name);
    removed();
  }
  if (args.includes("session-carry")) {
    // コンテナが消えると、中のコマンドも終わる
    if (stuck) {
      await new Promise<void>((resolve) => (removed = resolve));
      return { code: 137, stdout: "", stderr: "" };
    }
    const part = (kind: "first" | "rest") => ({ file: `/tmp/nd-carry-a1B2c3/${kind}.tar.zst`, bytes: Buffer.byteLength(PLAIN[kind]), omitted: OMITTED[kind] });
    return { code: 0, stdout: JSON.stringify({ first: part("first"), rest: part("rest") }), stderr: SECRET_NAME };
  }
  return ok();
};
const start = (): void =>
  h.start({
    sessionDocker: docker,
    editorExec: async (args) => {
      const stream = args[2] === "cat" ? Duplex.from({ readable: Readable.from([Buffer.from(PLAIN[String(args[3]).includes("first") ? "first" : "rest"])]), writable: new PassThrough().resume() }) : new PassThrough();
      return { stream, kill: () => undefined };
    },
    fetch: async (url, init) => {
      if (String(url) !== CARRY_URL) return await fetch(url, init);
      const form = init?.body as FormData;
      if (refusals > 0) {
        refusals -= 1;
        return new Response(SECRET_NAME, { status: 503 });
      }
      uploads.push({ fields: [...form.keys()], sealed: new Uint8Array(await (form.get("file") as Blob).arrayBuffer()), after: h.server.carries.length });
      return new Response(null, { status: 204 });
    },
  });
const steps = (): string[] => h.server.carries.map(({ step, part }) => `${step} ${part.part} ${part.session_id.slice(-2)}`);
const done = (count: number) => (): boolean => h.server.carries.filter(({ step }) => step === "complete").length >= count;
const packs = (): string[][] => dockerCalls.filter((args) => args.includes("session-carry"));
const beats = async (count: number): Promise<void> => {
  const from = h.server.heartbeats.length;
  await h.runUntil(() => h.server.heartbeats.length >= from + count);
};

describe("runCommand: 停止の後の再開用のコピー", { timeout: RUN_TIMEOUT_MS }, () => {
  it("止まったと知らせた後に、最初の分・後の分の順に送る。中身は宛先の PC の受け取りキーだけで開け、名前と送り先はログにも API への要求にも出ない", async () => {
    const identity = await addPeer();
    h.server.sessionInstructions = [stopOf()];
    start();
    await h.runUntil(done(2));

    expect(steps()).toEqual(["create first a1", "complete first a1", "create rest a1", "complete rest a1"]);
    const [first, , rest] = h.server.carries.map(({ part }) => part);
    expect(first).toMatchObject({ session_id: SES, generation: 1, bytes: uploads[0]!.sealed.length, omitted: 2, recipients: [PEER] });
    expect(rest).toMatchObject({ generation: 1, created_at: first!.created_at, bytes: uploads[1]!.sealed.length, omitted: 1 });
    // S3 は、ファイルより後の項目を読まない
    expect(uploads.map(({ fields }) => fields.at(-1))).toEqual(["file", "file"]);
    expect([await open(identity, uploads[0]!.sealed), await open(identity, uploads[1]!.sealed)]).toEqual([PLAIN.first, PLAIN.rest]);
    await expect(open(await generateHybridIdentity(), uploads[0]!.sealed)).rejects.toThrow();
    // 止まった知らせは、コピーを作り始める前に届いている
    const at = (route: string): number => h.server.paths.findIndex((path) => path.endsWith(route));
    expect(at("session_reports/create")).toBeLessThan(at("receiving_keys/list"));

    await h.runUntil(() => h.io.err.filter((line) => line.includes("session_carry_sent")).length === 2);
    const seen = [...h.io.err, ...h.io.out, ...h.server.http.requests.map(({ body }) => body.toString("utf8"))].join("\n");
    for (const hidden of [CARRY_URL, SECRET_NAME, PLAIN.first]) expect(seen).not.toContain(hidden);
    // 引き継がないものの一覧は、この PC にだけ残す
    expect(await createCarryOmittedStore(h.dir, "left").read(SES)).toEqual({ ok: true, omitted: [...OMITTED.first, ...OMITTED.rest] });
    // 移す先に選べる PC として知らせる
    expect(String(h.server.http.requests[0]!.headers["nd-runtime-features"]).split(",")).toContain("session_move");
    // 一時のコンテナも暗号文も残さない
    expect(carrying).toEqual(new Set());
    expect(await readdir(join(h.dir, "session-carries"))).toEqual([]);
  });

  it.each([
    ["受け取りキーを登録した PC が無い", async () => undefined],
    ["署名が端末キーと合わない", async () => void (await addPeer({ swapped: true }))],
  ])("受け取れる所有PC がほかに無ければ（%s）、まとめず、送らない", async (_name, arrange) => {
    await arrange();
    h.server.sessionInstructions = [stopOf()];
    start();
    await h.runUntil(() => h.server.paths.some((path) => path.endsWith("receiving_keys/list")));
    await beats(2);
    expect([packs(), h.server.carries, uploads, [...carrying]]).toEqual([[], [], [], []]);
  });

  it("フィーチャートグル session_move が Off の間は、相手の鍵も尋ねず、コピーも一覧も作らず、休ませる側も待たせない", async () => {
    turn(false);
    await addPeer();
    h.server.sessionInstructions = [stopOf()];
    start();
    await h.runUntil(() => h.server.sessionReports.length > 0);
    await beats(2);
    expect(h.server.paths.filter((path) => /receiving_keys|session_carries/.test(path))).toEqual([]);
    expect([packs(), uploads, existsSync(join(h.dir, CARRY_WAIT_FILE)), existsSync(join(h.dir, "session-carry-left"))]).toEqual([[], [], false, false]);
  });

  it("2 つのセッションを止めたら、どちらの最初の分も、後の分より先に送る", async () => {
    await addPeer();
    h.server.sessionInstructions = [stopOf(), stopOf(SES_2)];
    start();
    await h.runUntil(done(4));
    const parts = h.server.carries.filter(({ step }) => step === "complete").map(({ part }) => part.part);
    expect(parts).toEqual(["first", "first", "rest", "rest"]);
  });

  it("送り先が受けなければ、新しい送り先を受け取って送り直す", async () => {
    await addPeer();
    refusals = 1;
    h.server.sessionInstructions = [stopOf()];
    start();
    await h.runUntil(done(2));
    expect(steps().slice(0, 3)).toEqual(["create first a1", "create first a1", "complete first a1"]);
  });

  it("3 回とも送れなければあきらめ、理由の種類だけをログに残す", async () => {
    await addPeer();
    refusals = 9;
    h.server.sessionInstructions = [stopOf()];
    start();
    const failed = (): string | undefined => h.io.err.find((line) => line.includes("session_carry_failed"));
    await h.runUntil(() => failed() !== undefined);
    expect(steps()).toEqual(["create first a1", "create first a1", "create first a1"]);
    expect(JSON.parse(failed()!)).toMatchObject({ session_id: SES, reason: "failed" });
    expect(carrying).toEqual(new Set());
  });

  it("まとめている間も停止の知らせとハートビートは進み、次の指示を受けたら、作りかけを捨てて新しい世代で作り直す", async () => {
    await addPeer();
    stuck = true;
    h.server.sessionInstructions = [stopOf()];
    start();
    await h.runUntil(() => packs().length === 1);
    await beats(2);
    expect(h.server.sessionReports).toHaveLength(1);
    expect(carrying).toEqual(new Set([carryOf(SES)]));

    stuck = false;
    h.server.sessionInstructions = [stopOf(SES, 2)];
    await h.runUntil(done(2));
    expect(h.server.carries.map(({ part }) => part.generation)).toEqual([2, 2, 2, 2]);
  });

  it("セッションを削除したら、残した一覧も消す", async () => {
    const left = createCarryOmittedStore(h.dir, "left");
    await left.write(SES, OMITTED.first);
    await left.write(SES_2, OMITTED.rest);
    h.server.sessionInstructions = [{ ...stopOf(SES, 2), kind: "delete" }];
    start();
    await h.runUntil(() => h.server.sessionReports.some(({ kind }) => kind === "deleted"));
    expect([await left.read(SES), await left.read(SES_2)]).toEqual([{ ok: false, error: "not_found" }, { ok: true, omitted: OMITTED.rest }]);
  });

  it("前の起動が残した一時のコンテナと暗号文を、起動したときに消す", async () => {
    const left = join(h.dir, "session-carries", SES);
    await mkdir(left, { recursive: true });
    await writeFile(join(left, "first.age"), "x");
    carrying.add(carryOf(SES));
    start();
    await h.runUntil(() => carrying.size === 0 && !existsSync(left));
  });
});

describe("runCommand: PC を休ませる側が頼んだコピー", { timeout: RUN_TIMEOUT_MS }, () => {
  it("止まったことがハートビートで届いた後に、最初の分を送り、頼んだセッションを待ちのファイルから外す", async () => {
    await h.cleanup();
    h = await createStridedHarness({ server: { interval: 2 }, state: { session_generations: [{ session_id: SES, generation: 3 }] } });
    turn(true);
    await addPeer();
    start();
    await h.runUntil(() => existsSync(join(h.dir, CARRY_WAIT_FILE)));
    const before = h.server.heartbeats.length;
    await writeCarryWaits(h.dir, [SES]);
    await h.runUntil(done(1));
    expect(h.server.heartbeats.length).toBeGreaterThan(before);
    expect(h.server.carries[0]!.part).toMatchObject({ session_id: SES, generation: 3, part: "first" });
    let waits: string[] | null = [SES];
    for (let tries = 0; tries < 20 && waits?.length !== 0; tries += 1) {
      await h.settle();
      waits = await readCarryWaits(h.dir);
    }
    expect(waits).toEqual([]);
  });

  it("常駐が終わるときに、待ちのファイルを消す", async () => {
    start();
    await h.runUntil(() => existsSync(join(h.dir, CARRY_WAIT_FILE)));
    await h.stop();
    expect(existsSync(join(h.dir, CARRY_WAIT_FILE))).toBe(false);
  });
});
