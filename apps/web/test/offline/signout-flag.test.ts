// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSigninLock } from "../../src/offline/quarantine.ts";
import {
  flagPresent,
  readFlag,
  SIGNOUT_FLAG_KEY,
  type SignoutFlag,
  UNLINK_FLAG_KEY,
  updateFlag,
  watchFlag,
} from "../../src/offline/signout-flag.ts";

const SIGNOUT: SignoutFlag = {
  kind: "signout",
  id: "signout-example",
  fingerprint: "fp-a",
  step: "proof",
  started_at: "2026-01-02T03:04:05.000Z",
  nonce: null,
  logout_attempts: 0,
  api_revoke: null,
  cognito_revoke: null,
  unlink_result: null,
  unlink_reason: null,
};
const UNLINK: SignoutFlag = { kind: "unlink", id: "unlink-example", fingerprint: "fp-a", stage: "sent", unlink_reason: null };

const values = new Map<string, string>();
const storage = {
  getItem: (k: string) => values.get(k) ?? null,
  setItem: vi.fn((k: string, v: string) => void values.set(k, v)),
  removeItem: (k: string) => void values.delete(k),
};
const put = (key: string, flag: unknown) => values.set(key, JSON.stringify(flag));

beforeEach(() => {
  values.clear();
  storage.setItem.mockClear();
  vi.stubGlobal("localStorage", storage);
});
afterEach(() => vi.unstubAllGlobals());

describe("途中のフラグの読み出し", () => {
  it("どちらも無ければ null", async () => {
    expect(flagPresent()).toBe(false);
    await expect(readFlag()).resolves.toBeNull();
  });

  it.each([
    ["サインアウトのフラグ", SIGNOUT_FLAG_KEY, SIGNOUT],
    ["解除のフラグ", UNLINK_FLAG_KEY, UNLINK],
  ])("%s があれば読み、同期の印も立つ", async (_label, key, flag) => {
    put(key, flag);
    expect(flagPresent()).toBe(true);
    await expect(readFlag()).resolves.toEqual(flag);
  });

  it("両方あれば、サインアウトのフラグを読む", async () => {
    put(UNLINK_FLAG_KEY, UNLINK);
    put(SIGNOUT_FLAG_KEY, SIGNOUT);
    await expect(readFlag()).resolves.toEqual(SIGNOUT);
  });

  it("読めない値でも同期の印は立ち、読み出しは投げる（無いものとして進まない）", async () => {
    values.set(SIGNOUT_FLAG_KEY, "{");
    expect(flagPresent()).toBe(true);
    await expect(readFlag()).rejects.toThrow();
  });
});

describe("updateFlag", () => {
  it("段と理由を 1 回の書き込みで更新する", async () => {
    put(UNLINK_FLAG_KEY, UNLINK);
    const next = await withSigninLock(() =>
      updateFlag((flag) => (flag.kind === "unlink" ? { ...flag, stage: "check_session", unlink_reason: "state_mismatch" } : flag)),
    );
    expect(next).toMatchObject({ stage: "check_session", unlink_reason: "state_mismatch" });
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    await expect(readFlag()).resolves.toEqual(next);
  });

  it("解除のフラグをサインアウトのフラグへ置き換えると、解除のフラグは残らない", async () => {
    put(UNLINK_FLAG_KEY, UNLINK);
    await withSigninLock(() => updateFlag(() => SIGNOUT));
    expect(values.has(UNLINK_FLAG_KEY)).toBe(false);
    await expect(readFlag()).resolves.toEqual(SIGNOUT);
  });

  it("錠を持たないと拒み、書き換えない", async () => {
    put(UNLINK_FLAG_KEY, UNLINK);
    await expect(updateFlag(() => SIGNOUT)).rejects.toThrow();
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("書けなければ投げ、前の段のまま残る", async () => {
    put(UNLINK_FLAG_KEY, UNLINK);
    storage.setItem.mockImplementationOnce(() => {
      throw new Error("QuotaExceededError");
    });
    await expect(withSigninLock(() => updateFlag(() => SIGNOUT))).rejects.toThrow();
    await expect(readFlag()).resolves.toEqual(UNLINK);
  });

  it("フラグが無ければ投げる", async () => {
    await expect(withSigninLock(() => updateFlag((flag) => flag))).rejects.toThrow();
  });
});

describe("watchFlag", () => {
  const storageEvent = (key: string | null, newValue: string | null) => Object.assign(new Event("storage"), { key, newValue });

  it("ほかのタブがどちらかのフラグを置いたときだけ呼び、止めた後は呼ばない", () => {
    const target = new EventTarget();
    const seen = vi.fn();
    const stop = watchFlag(seen, target);
    target.dispatchEvent(storageEvent("other", "x"));
    target.dispatchEvent(storageEvent(SIGNOUT_FLAG_KEY, null));
    expect(seen).not.toHaveBeenCalled();
    target.dispatchEvent(storageEvent(SIGNOUT_FLAG_KEY, "{}"));
    target.dispatchEvent(storageEvent(UNLINK_FLAG_KEY, "{}"));
    expect(seen).toHaveBeenCalledTimes(2);
    stop();
    target.dispatchEvent(storageEvent(SIGNOUT_FLAG_KEY, "{}"));
    expect(seen).toHaveBeenCalledTimes(2);
  });
});
