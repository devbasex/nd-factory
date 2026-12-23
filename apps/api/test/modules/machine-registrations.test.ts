import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { machineRegistrationsConfirmCodeHandler, machineRegistrationsCreateHandler, machineRegistrationsGetHandler, setupCommandsOf } from "../../src/modules/machines/registrations.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { API_URL, bodyOf, heartbeatBody, machineRowNow, makeKey, MCH, newEnv, OWNER, send, type Env, type KeyPair } from "./machine-harness.ts";

// コマンド 1 つの登録（machine-setup.md の「コマンド 1 つの登録」）。フロントの 2 つの操作のハンドラーを直に呼び、マシンの 2 つの経路は本物の
// エンドポイント machine の処理へ要求を組んで送る。値はすべてテストの中で作った作り物

const CLAIM_PATH = "/v1/machine/registrations/create";
const CONFIRM_PATH = "/v1/machine/registration_confirmations/create";
const OTHER = "usr_01890a5d-ac96-774b-bcce-000000000002";

const ctxOf = (e: Env, userId: string = OWNER): HandlerContext =>
  ({ principal: { kind: "human", userId, cognitoSub: "acme-sub", sessionId: "acme-jti", boundAuthTime: "2026-12-11T03:00:00.000Z", authTime: 0 }, db: e.userDb, clock: e.deps.clock }) as unknown as HandlerContext;

type Issued = { machine_id: string; code: string; confirm_code: string };

async function issue(e: Env): Promise<Issued> {
  const out = await machineRegistrationsCreateHandler(e.deps)({ idempotency_key: "0193a1b2-0000-7000-8000-000000000001" }, ctxOf(e));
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
