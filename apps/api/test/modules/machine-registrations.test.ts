import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, type LocalSessionRow, machineCodec, machineCountCodec, retiredKeyKey, sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it, vi } from "vitest";
import { machineRegistrationsConfirmCodeHandler, machineRegistrationsCreateHandler, machineRegistrationsGetHandler, setupCommandsOf } from "../../src/modules/machines/registrations.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { API_URL, bodyOf, heartbeatBody, INCARNATION, machineRowNow, machineRowOf, makeKey, MCH, newEnv, NOW, OWNER, send, type Env, type KeyPair } from "./machine-harness.ts";

// コマンド 1 つの登録（machine-setup.md の「コマンド 1 つの登録」）。フロントの 2 つの操作のハンドラーを直に呼び、マシンの 2 つの経路は本物の
// エンドポイント machine の処理へ要求を組んで送る。値はすべてテストの中で作った作り物

const CLAIM_PATH = "/v1/machine/registrations/create";
const CONFIRM_PATH = "/v1/machine/registration_confirmations/create";
const OTHER = "usr_01890a5d-ac96-774b-bcce-000000000002";

const ctxOf = (e: Env, userId: string = OWNER): HandlerContext =>
  ({ principal: { kind: "human", userId, cognitoSub: "acme-sub", sessionId: "acme-jti", boundAuthTime: "2026-12-11T03:00:00.000Z", authTime: 0 }, db: e.userDb, clock: e.deps.clock }) as unknown as HandlerContext;

type Issued = { machine_id: string; code: string; confirm_code: string };

async function issue(e: Env, guide?: { machine_id: string; session_id: string }): Promise<Issued> {
  const out = await machineRegistrationsCreateHandler(e.deps)({ idempotency_key: "0193a1b2-0000-7000-8000-000000000001", ...(guide === undefined ? {} : { guide }) }, ctxOf(e));
  const outcome = await writeAtomically(e.userDb, out.writes);
  if (!outcome.ok) throw new Error("登録コードを書けない");
  return (out.result as unknown as { item: Issued }).item;
}

async function stepOf(e: Env, machineId: string): Promise<Record<string, unknown>> {
  const out = await machineRegistrationsGetHandler(e.deps)({ machine_id: machineId }, ctxOf(e));
  return (out.result as unknown as { item: Record<string, unknown> }).item;
}

async function reissue(e: Env, machineId: string, userId: string = OWNER): Promise<{ result: Record<string, unknown>; code: string }> {
  const out = await machineRegistrationsConfirmCodeHandler()({ machine_id: machineId, idempotency_key: "0193a1b2-0000-7000-8000-000000000002" }, ctxOf(e, userId));
  if (out.writes.length > 0 && !(await writeAtomically(e.userDb, out.writes)).ok) throw new Error("確認コードを書けない");
  const result = out.result as unknown as Record<string, unknown>;
  return { result, code: String((result["item"] as Record<string, unknown> | undefined)?.["confirm_code"]) };
}

const claimBody = (key: KeyPair, over: Record<string, unknown> = {}) => ({ name: "acme-linux", os: "linux", key_storage: "file", registration_jwk: key.jwk, ...over });

const claim = (e: Env, code: string, key: KeyPair, over: Record<string, unknown> = {}) => send(e, { path: CLAIM_PATH, token: code, key, body: claimBody(key, over) });
const confirm = (e: Env, code: string, key: KeyPair, confirmCode: string | null) => send(e, { path: CONFIRM_PATH, token: code, key, body: { confirm_code: confirmCode } });
const wrong = (code: string): string => (code === "000000" ? "111111" : "000000");

describe("コマンド 1 つの登録", () => {
  it("待っている → 見つかった → 常駐サービスを入れている → 動作環境の確認、と進み、token は端末キーに結ぶ", async () => {
    const e = await newEnv();
    const key = await makeKey();
    const issued = await issue(e);
    expect(issued.code).toMatch(/^ndfr_usr_/);
    expect(issued.confirm_code).toMatch(/^\d{6}$/);
    expect((await stepOf(e, issued.machine_id))["step"]).toBe("waiting");

    const found = await claim(e, issued.code, key);
    expect(found.statusCode).toBe(200);
    expect(bodyOf(found)).toEqual({ account: "acme-owner", update: false });
    expect(await stepOf(e, issued.machine_id)).toMatchObject({ step: "found", name: "acme-linux", os: "linux", update: false });

    const done = await confirm(e, issued.code, key, issued.confirm_code);
    expect(done.statusCode).toBe(200);
    const token = String(bodyOf(done)["token"]);
    expect(bodyOf(done)["result"]).toBe("registered");
    expect(token.startsWith(`ndfm_${OWNER}.${issued.machine_id}.`)).toBe(true);
    expect(machineRowNow(e, issued.machine_id)).toMatchObject({ state: "pending", fingerprint: key.jkt, name: "acme-linux" });
    expect((await stepOf(e, issued.machine_id))["step"]).toBe("installing");

    // 最初のハートビート（setup が送る）と、常駐サービスのハートビート（Docker の様子を載せる）
    const first = await send(e, { token, key, body: heartbeatBody({}, key) });
    expect(first.statusCode).toBe(200);
    expect(bodyOf(first)["owner_name"]).toBe("acme-owner");
    expect((await stepOf(e, issued.machine_id))["step"]).toBe("installing");
    const next = String(bodyOf(first)["token"]);
    const nonce = first.headers["DPoP-Nonce"] ?? "";
    expect((await send(e, { token: next, key, nonce, body: heartbeatBody({ containers: { state: "docker_unavailable" } }) })).statusCode).toBe(200);
    expect(await stepOf(e, issued.machine_id)).toMatchObject({ step: "ready", containers: "docker_unavailable" });
  });

  it("期限切れのコードを断る", async () => {
    const e = await newEnv();
    const issued = await issue(e);
    e.clock.ms += 600_001;
    const response = await claim(e, issued.code, await makeKey());
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)["reason"]).toBe("registration_closed");
    expect((await stepOf(e, issued.machine_id))["step"]).toBe("expired");
  });

  it("使用済みのコードを断る（別の端末キーでも、登録を終えた後の同じ端末キーでも）", async () => {
    const e = await newEnv();
    const key = await makeKey();
    const issued = await issue(e);
    expect((await claim(e, issued.code, key)).statusCode).toBe(200);
    const other = await claim(e, issued.code, await makeKey());
    expect(other.statusCode).toBe(409);
    expect(bodyOf(other)["reason"]).toBe("registration_closed");
    expect((await confirm(e, issued.code, key, issued.confirm_code)).statusCode).toBe(200);
    expect(bodyOf(await claim(e, issued.code, key))["reason"]).toBe("registration_closed");
    expect(bodyOf(await confirm(e, issued.code, key, issued.confirm_code))["reason"]).toBe("registration_closed");
  });

  it("別の人のコード（持ち主の部分を書き換えたもの）と、秘密の違うコードを断る", async () => {
    const e = await newEnv();
    const key = await makeKey();
    const issued = await issue(e);
    const swapped = issued.code.replace(OWNER, OTHER);
    expect(bodyOf(await claim(e, swapped, key))["reason"]).toBe("registration_invalid");
    const forged = `${issued.code.slice(0, issued.code.lastIndexOf(".") + 1)}${"x".repeat(43)}`;
    expect(bodyOf(await claim(e, forged, key))["reason"]).toBe("registration_invalid");
    expect((await stepOf(e, issued.machine_id))["step"]).toBe("waiting");
  });

  it("見つけた端末キーと別のキーの確認を断る", async () => {
    const e = await newEnv();
    const key = await makeKey();
    const issued = await issue(e);
    await claim(e, issued.code, key);
    const response = await confirm(e, issued.code, await makeKey(), issued.confirm_code);
    expect(bodyOf(response)["reason"]).toBe("registration_invalid");
    expect(machineRowNow(e, issued.machine_id)).toBeUndefined();
  });

  it("確認コードを 3 回違えると、登録コードごと閉じる", async () => {
    const e = await newEnv();
    const key = await makeKey();
    const issued = await issue(e);
    await claim(e, issued.code, key);
    const bad = wrong(issued.confirm_code);
    expect(bodyOf(await confirm(e, issued.code, key, bad))).toMatchObject({ reason: "confirm_code_mismatch", attempts_left: 2 });
    expect(bodyOf(await confirm(e, issued.code, key, bad))).toMatchObject({ reason: "confirm_code_mismatch", attempts_left: 1 });
    expect(bodyOf(await confirm(e, issued.code, key, bad))["reason"]).toBe("registration_closed");
    expect(bodyOf(await confirm(e, issued.code, key, issued.confirm_code))["reason"]).toBe("registration_closed");
    expect(await stepOf(e, issued.machine_id)).toMatchObject({ step: "failed", attempts_left: 0 });
    expect(machineRowNow(e, issued.machine_id)).toBeUndefined();
  });

  it("端末で断ると、マシンを登録しない", async () => {
    const e = await newEnv();
    const key = await makeKey();
    const issued = await issue(e);
    await claim(e, issued.code, key);
    const response = await confirm(e, issued.code, key, null);
    expect(bodyOf(response)).toEqual({ result: "declined" });
    expect(machineRowNow(e, issued.machine_id)).toBeUndefined();
    expect((await stepOf(e, issued.machine_id))["step"]).toBe("declined");
  });

  it("呼び名の無い持ち主の登録は、端末へ空の呼び名を返す", async () => {
    const e = await newEnv();
    e.table.seed("users", { ...e.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" })!, display_name: "" });
    const key = await makeKey();
    const issued = await issue(e);
    expect(bodyOf(await claim(e, issued.code, key))).toEqual({ account: "", update: false });
    const token = String(bodyOf(await confirm(e, issued.code, key, issued.confirm_code))["token"]);
    expect(bodyOf(await send(e, { token, key, body: heartbeatBody({}, key) }))).not.toHaveProperty("owner_name");
  });

  it("登録済みのマシンで打つと、新しいマシンを作らず更新になる", async () => {
    const e = await newEnv({ machine: { state: "online", containers: "ready" } });
    const issued = await issue(e);
    const found = await claim(e, issued.code, e.key, { existing_machine_id: MCH });
    expect(bodyOf(found)).toEqual({ account: "acme-owner", update: true });
    expect(bodyOf(await confirm(e, issued.code, e.key, issued.confirm_code))).toEqual({ result: "updated" });
    expect(machineRowNow(e, issued.machine_id)).toBeUndefined();
    expect(await stepOf(e, issued.machine_id)).toMatchObject({ step: "ready", update: true, containers: "ready" });
  });

  it("ほかの人は、登録の進みを読めない", async () => {
    const e = await newEnv();
    const issued = await issue(e);
    const out = await machineRegistrationsGetHandler(e.deps)({ machine_id: issued.machine_id }, ctxOf(e, OTHER));
    expect(out.result).toMatchObject({ ok: false, status: 404 });
  });

  it("見つかった後に確認コードを出し直すと、新しいコードで登録が終わり、前のコードは使えない", async () => {
    const e = await newEnv();
    const key = await makeKey();
    const issued = await issue(e);
    await claim(e, issued.code, key);
    const again = await reissue(e, issued.machine_id);
    expect(again.code).toMatch(/^\d{6}$/);
    // 100 万分の 1 で前のコードと同じ値になるので、違うときだけ前のコードを試す
    if (again.code !== issued.confirm_code) expect(bodyOf(await confirm(e, issued.code, key, issued.confirm_code))["reason"]).toBe("confirm_code_mismatch");
    expect(bodyOf(await confirm(e, issued.code, key, again.code))["result"]).toBe("registered");
    expect((await stepOf(e, issued.machine_id))["step"]).toBe("installing");
  });

  it("確認コードを出し直しても、違えた回数と期限は戻らない", async () => {
    const e = await newEnv();
    const key = await makeKey();
    const issued = await issue(e);
    await claim(e, issued.code, key);
    await confirm(e, issued.code, key, wrong(issued.confirm_code));
    const before = await stepOf(e, issued.machine_id);
    const again = await reissue(e, issued.machine_id);
    expect(await stepOf(e, issued.machine_id)).toEqual(before);
    await confirm(e, issued.code, key, wrong(again.code));
    expect(bodyOf(await confirm(e, issued.code, key, wrong(again.code)))["reason"]).toBe("registration_closed");
    expect((await stepOf(e, issued.machine_id))["step"]).toBe("failed");
  });

  it("見つかる前・期限切れ・登録の後と、ほかの人には、確認コードを出し直さない", async () => {
    const e = await newEnv();
    const key = await makeKey();
    const issued = await issue(e);
    const refused = { ok: false, status: 409, reason: "registration_not_confirming" };
    expect((await reissue(e, issued.machine_id)).result).toEqual(refused);
    await claim(e, issued.code, key);
    expect((await reissue(e, issued.machine_id, OTHER)).result).toMatchObject({ ok: false, status: 404 });
    await confirm(e, issued.code, key, issued.confirm_code);
    expect((await reissue(e, issued.machine_id)).result).toEqual(refused);

    const late = await issue(e);
    await claim(e, late.code, await makeKey());
    e.clock.ms += 600_001;
    expect((await reissue(e, late.machine_id)).result).toEqual(refused);
  });

  it("登録コードと確認コードと token をログに出さない", async () => {
    const lines: string[] = [];
    const base = await newEnv();
    const deps = { ...base.deps, logFor: (context: Parameters<typeof base.deps.logFor>[0]) => createLogger(context, (line) => void lines.push(line)) };
    const e: Env = { ...base, deps, handler: createMachineHandler(deps, createLocalMachineRoutes(base.localDeps), createApprovalMachineRoutes({ github: null })) };
    const key = await makeKey();
    const issued = await issue(e);
    await claim(e, issued.code, key);
    await confirm(e, issued.code, key, wrong(issued.confirm_code));
    const again = await reissue(e, issued.machine_id);
    const token = String(bodyOf(await confirm(e, issued.code, key, again.code))["token"]);
    const secret = issued.code.slice(issued.code.lastIndexOf(".") + 1);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain(secret);
      expect(line).not.toContain(issued.confirm_code);
      expect(line).not.toContain(again.code);
      expect(line).not.toContain(token.slice(token.lastIndexOf(".") + 1));
    }
  });

  it("OS ごとのコマンドは、nd-setup.sh の取得と照合と sh での実行を 1 行にし、PC の Node.js を使わない（#1718）", async () => {
    const setup = { url: "https://cdn.example.com/nd-setup-bbbbbbbbbbbb.sh", sha256: "b".repeat(64) };
    const commands = await setupCommandsOf({ downloads: { url: "https://cdn.example.com/nd-runtime.mjs", sha256: "a".repeat(64), setup }, apiUrl: API_URL, responseChain: null }, "ndfr_example");
    expect(commands?.macos).toBe(
      `curl -fsSLo nd-setup.sh '${setup.url}' && echo '${"b".repeat(64)}  nd-setup.sh' | shasum -a 256 -c - && sh nd-setup.sh --runtime 'https://cdn.example.com/nd-runtime.mjs' --api ${API_URL} --code ndfr_example`,
    );
    expect(commands?.linux).toContain("| sha256sum -c - && sh nd-setup.sh --runtime");
    for (const line of [commands?.macos, commands?.linux]) expect(line).not.toMatch(/\bnode\b/);
    // nd-setup.sh を配っていなければ、コマンドを出さない
    expect(await setupCommandsOf({ downloads: { url: "https://cdn.example.com/nd-runtime.mjs", sha256: "a".repeat(64) }, apiUrl: API_URL, responseChain: null }, "ndfr_example")).toBeNull();
    expect(await setupCommandsOf({ downloads: null, apiUrl: API_URL, responseChain: null }, "ndfr_example")).toBeNull();
  });
});

describe("登録の確認の断り（現状固定）", () => {
  /** 見つけた後、確認を送る前まで進める */
  async function found(e: Env): Promise<{ key: KeyPair; issued: Issued }> {
    const key = await makeKey();
    const issued = await issue(e);
    expect((await claim(e, issued.code, key)).statusCode).toBe(200);
    return { key, issued };
  }
  const seedCount = (e: Env, active: number) => e.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, active }));
  const retire = (e: Env, key: KeyPair) => e.table.seed("local", { ...retiredKeyKey({ fingerprint: key.jkt }), schema_version: 1, fingerprint: key.jkt });
  /** 確認の行を読んだ後、書く直前に割り込む */
  const beforeWrite = (e: Env, change: () => unknown) => {
    const write = e.deps.db.transactWrite.bind(e.deps.db);
    vi.spyOn(e.deps.db, "transactWrite").mockImplementationOnce(async (items) => {
      await change();
      return await write(items);
    });
  };
  const bump = (e: Env, machineId: string) => () => {
    const row = e.table.row("local", { pk: `USER#${OWNER}`, sk: `REGISTRATION#${machineId}` })!;
    e.table.seed("local", { ...row, version: Number(row["version"]) + 1 });
  };

  it("本文の形が違えば 400 body_invalid", async () => {
    const e = await newEnv();
    const { key, issued } = await found(e);
    const response = await send(e, { path: CONFIRM_PATH, token: issued.code, key, body: {} });
    expect([response.statusCode, bodyOf(response)["reason"]]).toEqual([400, "body_invalid"]);
  });

  it("見つける前と、期限を過ぎた後の確認は、登録コードが閉じていると断る", async () => {
    const e = await newEnv();
    const waiting = await issue(e);
    expect(bodyOf(await confirm(e, waiting.code, await makeKey(), waiting.confirm_code))["reason"]).toBe("registration_closed");
    const { key, issued } = await found(e);
    e.clock.ms += 600_001;
    expect(bodyOf(await confirm(e, issued.code, key, issued.confirm_code))["reason"]).toBe("registration_closed");
    expect(bodyOf(await confirm(e, issued.code, await makeKey(), issued.confirm_code))["reason"]).toBe("registration_invalid");
  });

  it("マシンの数が上限なら 409 machine_limit_reached で、登録コードは閉じない", async () => {
    const e = await newEnv();
    const { key, issued } = await found(e);
    seedCount(e, 10);
    const response = await confirm(e, issued.code, key, issued.confirm_code);
    expect([response.statusCode, bodyOf(response)]).toMatchObject([409, { reason: "machine_limit_reached", capacity: { now: 10, limit: 10, unit: "items", reduce: "remove" } }]);
    expect(machineRowNow(e, issued.machine_id)).toBeUndefined();
    expect((await stepOf(e, issued.machine_id))["step"]).toBe("found");
  });

  it("マシンの数が上限なら、登録コードを作らず、今の値・上限・減らし方を付けて断る", async () => {
    const e = await newEnv();
    seedCount(e, 10);
    expect(await machineRegistrationsCreateHandler(e.deps)({ idempotency_key: "0193a1b2-0000-7000-8000-000000000001" }, ctxOf(e))).toEqual({
      result: { ok: false, status: 409, reason: "machine_limit_reached", capacity: { now: 10, limit: 10, unit: "items", reduce: "remove" } },
      writes: [],
    });
  });

  describe("並んだ確認", () => {
    const activeOf = (e: Env) => e.table.row("local", { pk: `USER#${OWNER}`, sk: "MACHINE_COUNT" })?.["active"];
    /** 後の方が数を読んでから書くまでの間に、先の方の確認を終える */
    async function race(e: Env, first: { key: KeyPair; issued: Issued }, second: { key: KeyPair; issued: Issued }) {
      const replies: Awaited<ReturnType<typeof confirm>>[] = [];
      beforeWrite(e, async () => replies.push(await confirm(e, first.issued.code, first.key, first.issued.confirm_code)));
      replies.push(await confirm(e, second.issued.code, second.key, second.issued.confirm_code));
      return replies.map((reply) => ({ status: reply.statusCode, body: bodyOf(reply) }));
    }

    it("数の行が無い人の 2 台は、上限に達していなければ両方を登録する", async () => {
      const e = await newEnv({ limits: { maxMachinesPerUser: 2 } });
      const [first, second] = [await found(e), await found(e)];
      expect(await race(e, first, second)).toMatchObject([{ status: 200, body: { result: "registered" } }, { status: 200, body: { result: "registered" } }]);
      expect([first, second].map(({ issued }) => machineRowNow(e, issued.machine_id)?.["state"])).toEqual(["pending", "pending"]);
      expect(activeOf(e)).toBe(2);
    });

    it.each([
      ["数の行が無い", null, 1],
      ["数の行がある", 1, 2],
    ])("%s人の並んだ登録で上限に達したら、後の方を今の数と上限を付けて断り、登録コードは閉じない", async (_name, active, limit) => {
      const e = await newEnv({ limits: { maxMachinesPerUser: limit } });
      const [first, second] = [await found(e), await found(e)];
      if (active !== null) seedCount(e, active);
      expect(await race(e, first, second)).toMatchObject([{ status: 200 }, { status: 409, body: { reason: "machine_limit_reached", capacity: { now: limit, limit } } }]);
      expect(machineRowNow(e, second.issued.machine_id)).toBeUndefined();
      expect(activeOf(e)).toBe(limit);
      expect((await stepOf(e, second.issued.machine_id))["step"]).toBe("found");
    });

    it("同じ登録コードの 2 つは、1 つだけを登録し、後の方は登録コードが閉じていると断る", async () => {
      const e = await newEnv();
      const one = await found(e);
      expect(await race(e, one, one)).toMatchObject([{ status: 200 }, { status: 409, body: { reason: "registration_closed" } }]);
      expect(activeOf(e)).toBe(1);
    });

    it("数が上限の前後を行き来し続けても、試し直しを打ち切って断る", async () => {
      const e = await newEnv();
      const { key, issued } = await found(e);
      seedCount(e, 9);
      const write = e.deps.db.transactWrite.bind(e.deps.db);
      vi.spyOn(e.deps.db, "transactWrite").mockImplementation(async (items) => {
        seedCount(e, 10);
        await write(items).finally(() => seedCount(e, 9));
      });
      expect(bodyOf(await confirm(e, issued.code, key, issued.confirm_code))).toMatchObject({ reason: "machine_limit_reached", capacity: { now: 10, limit: 10 } });
      expect(machineRowNow(e, issued.machine_id)).toBeUndefined();
    });
  });

  it("数を読んだ後に上限へ達しても 409 machine_limit_reached", async () => {
    const e = await newEnv();
    const { key, issued } = await found(e);
    seedCount(e, 9);
    beforeWrite(e, () => seedCount(e, 10));
    const response = await confirm(e, issued.code, key, issued.confirm_code);
    expect([response.statusCode, bodyOf(response)]).toMatchObject([409, { reason: "machine_limit_reached", capacity: { now: 10, limit: 10, unit: "items", reduce: "remove" } }]);
  });

  it("止めた端末キーは 409 machine_key_retired", async () => {
    const e = await newEnv();
    const { key, issued } = await found(e);
    retire(e, key);
    const response = await confirm(e, issued.code, key, issued.confirm_code);
    expect([response.statusCode, bodyOf(response)["reason"]]).toEqual([409, "machine_key_retired"]);
    expect(machineRowNow(e, issued.machine_id)).toBeUndefined();
  });

  it.each([
    ["端末で断る", () => null],
    ["違う確認コード", (issued: Issued) => wrong(issued.confirm_code)],
    ["正しい確認コード", (issued: Issued) => issued.confirm_code],
  ])("登録の行がほかの書き込みと重なったら、登録コードが閉じていると断る: %s", async (_name, codeOf) => {
    const e = await newEnv();
    const { key, issued } = await found(e);
    beforeWrite(e, bump(e, issued.machine_id));
    expect(bodyOf(await confirm(e, issued.code, key, codeOf(issued)))["reason"]).toBe("registration_closed");
    expect(machineRowNow(e, issued.machine_id)).toBeUndefined();
  });

  it("登録済みのマシンの更新も、ほかの書き込みと重なったら閉じていると断る", async () => {
    const e = await newEnv({ machine: { state: "online" } });
    const issued = await issue(e);
    await claim(e, issued.code, e.key, { existing_machine_id: MCH });
    beforeWrite(e, bump(e, issued.machine_id));
    expect(bodyOf(await confirm(e, issued.code, e.key, issued.confirm_code))["reason"]).toBe("registration_closed");
  });
});

describe("会話の案内で PC を追加する（#1600。machine-setup.md の「会話の案内で PC を追加する」）", () => {
  const SES = "ses_01890a5d-ac96-774b-bcce-000000000021";
  const GUIDE = { machine_id: MCH, session_id: SES };
  const EXPIRE = Math.floor(NOW / 1000) + 86_400;

  // 案内しているミッションのセッションと、その会話
  async function guided(over: { mission?: boolean; machineId?: `mch_${string}`; logSink?: (line: string) => void } = {}): Promise<Env> {
    const e = await newEnv({ machine: { state: "online" }, ...(over.logSink === undefined ? {} : { logSink: over.logSink }) });
    const machine_id = over.machineId ?? MCH;
    if (over.machineId !== undefined) e.table.seed("local", writeRow(machineCodec, machineRowOf(e.key, e.secret, { user_id: OTHER, machine_id: over.machineId, state: "online" })));
    const at = new Date(NOW).toISOString();
    const consultation = { theme_id: "thm_01890a5d-ac96-774b-bcce-000000000031", web: false, ...(over.mission === false ? {} : { mission: true }) };
    e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id, session_id: SES, project_id: "prj_01890a5d-ac96-774b-bcce-000000000041", team_id: "team_01890a5d-ac96-774b-bcce-000000000051", repository: "acme/ndf-home", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: at, updated_at: at, consultation } as SessionContainerRow));
    e.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id, container_id: SES, session_id: "organizer-1", name: "", role: "organizer", started_at: at, files: {}, next_seq: 1, expire_at: EXPIRE } as unknown as LocalSessionRow));
    return e;
  }
  const told = (e: Env) => e.table.rows("local").filter((row) => String(row["sk"]).startsWith("INPUT#"));

  // 登録コードを受け取ってから、最初のハートビートの手前まで
  async function registered(e: Env, issued: Issued, name = "acme-linux") {
    const key = await makeKey();
    await claim(e, issued.code, key, { name });
    return { key, token: String(bodyOf(await confirm(e, issued.code, key, issued.confirm_code))["token"]) };
  }

  it("最初のハートビートを受けたときに 1 回だけ、案内している会話へつながったことを知らせる", async () => {
    const e = await guided();
    const issued = await issue(e, GUIDE);
    const { key, token } = await registered(e, issued);
    // 登録しただけでは、つながったと言わない
    expect(told(e)).toEqual([]);

    const first = await send(e, { token, key, body: heartbeatBody({}, key) });
    expect(first.statusCode).toBe(200);
    expect(told(e)).toMatchObject([{ machine_id: MCH, container_id: SES, session_id: "organizer-1", question_id: null, origin: "machine_added", state: "pending" }]);
    const text = (told(e)[0]!["answers"] as string[])[0];
    expect(text).toContain("PC「acme-linux」が nd-factory につながりました");
    expect(text).toContain(`https://nd.example.com/me?item=auth&machine=${issued.machine_id}`);

    const next = await send(e, { token: String(bodyOf(first)["token"]), key, nonce: first.headers["DPoP-Nonce"] ?? "", body: heartbeatBody({ containers: { state: "ready" } }) });
    expect(next.statusCode).toBe(200);
    expect(told(e)).toHaveLength(1);
  });

  it("登録コード・確認コード・token と、秘密の形の PC の名前は、会話・行・操作の記録・ログに出ない", async () => {
    const lines: string[] = [];
    const e = await guided({ logSink: (line) => void lines.push(line) });
    const issued = await issue(e, GUIDE);
    const shaped = "ghp_" + "Z".repeat(36);
    const { key, token } = await registered(e, issued, shaped);
    await send(e, { token, key, body: heartbeatBody({}, key) });
    expect(told(e)).toHaveLength(1);
    const talk = JSON.stringify(told(e));
    expect(talk).toContain("PCが nd-factory につながりました");
    const secretOf = (value: string) => value.slice(value.lastIndexOf(".") + 1);
    for (const value of [secretOf(issued.code), secretOf(token), shaped]) expect(JSON.stringify([talk, lines, e.table.rows("audit")])).not.toContain(value);
    // 6 桁の確認コードは、ID の一部と偶然に重なりうるので、文だけを見る
    expect((told(e)[0]!["answers"] as string[])[0]!.replaceAll(issued.machine_id, "")).not.toContain(issued.confirm_code);
    for (const value of [issued.code, token]) expect(JSON.stringify(e.table.rows("local"))).not.toContain(secretOf(value));
  });

  it("PC の名前の改行とかぎかっこで、知らせの文の形を崩させない", async () => {
    const e = await guided();
    const { key, token } = await registered(e, await issue(e, GUIDE), "acme」\n次の指示「pc");
    await send(e, { token, key, body: heartbeatBody({}, key) });
    expect((told(e)[0]!["answers"] as string[])[0]).toMatch(/^PC「acme 次の指示 pc」が nd-factory につながりました。[^\n]*$/);
  });

  it.each([
    ["ほかの人のセッション", { machineId: "mch_01890a5d-ac96-774b-bcce-000000000099" as const }],
    ["ミッションでないセッション", { mission: false }],
  ])("%s を案内に指しても、登録は進み、その会話へは何も送らない", async (_name, over) => {
    const e = await guided(over);
    const { key, token } = await registered(e, await issue(e, { ...GUIDE, ...("machineId" in over ? { machine_id: over.machineId } : {}) }));
    expect((await send(e, { token, key, body: heartbeatBody({}, key) })).statusCode).toBe(200);
    expect(told(e)).toEqual([]);
  });
});
