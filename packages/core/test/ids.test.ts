import { ID_KINDS } from "@nd-factory/contracts/ids";
import { describe, expect, it } from "vitest";
import { createClock } from "../src/clock.ts";
import { idEpochMs, newCodeVerifier, newConfirmCode, newId, newIdempotencyKey, newPhoneNumber, newTokenSecret, parseId, type Id } from "../src/ids.ts";

// 単調性の状態はモジュールに 1 つあるため、このファイルの時計は前のテストより先の時刻から始める
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function fixedClock(ms: number) {
  return createClock(() => ms);
}

describe("newId", () => {
  it("頭と UUIDv7 の形で、時刻の部分が時計のミリ秒", () => {
    const ms = Date.UTC(2026, 10, 21, 0, 0, 0, 1);
    const id = newId("usr", fixedClock(ms));
    expect(id.startsWith("usr_")).toBe(true);
    expect(id.slice(4)).toMatch(UUID_V7);
    expect(idEpochMs(id)).toBe(ms);
  });

  it("どの種類の頭でも parseId が受ける形を作る", () => {
    const clock = fixedClock(Date.UTC(2026, 10, 21, 0, 0, 1));
    for (const kind of ID_KINDS) expect(parseId(kind, newId(kind, clock))).not.toBeNull();
  });

  it("2 つ作ると後の方が大きい", () => {
    let ms = Date.UTC(2026, 10, 21, 0, 0, 2);
    const clock = createClock(() => (ms += 5));
    const first = newId("prj", clock);
    const second = newId("prj", clock);
    expect(second > first).toBe(true);
  });

  it("同じミリ秒の中で 1,000 個作っても重ならず、作った順に並ぶ", () => {
    const ms = Date.UTC(2026, 10, 21, 0, 0, 3);
    const clock = fixedClock(ms);
    const ids = Array.from({ length: 1_000 }, () => newId("aud", clock));
    expect(new Set(ids).size).toBe(1_000);
    expect([...ids].sort()).toEqual(ids);
    expect(idEpochMs(ids[0] as Id)).toBe(ms);
  });

  it("時計が戻っても前の値より大きい", () => {
    const later = Date.UTC(2026, 10, 21, 0, 0, 5);
    const first = newId("spr", fixedClock(later));
    const second = newId("spr", fixedClock(later - 1_000));
    expect(second > first).toBe(true);
    expect(idEpochMs(second)).toBe(later);
  });

  it("集合に無い種類は型で弾き、型の外から来ても実行の時に投げる", () => {
    const clock = fixedClock(Date.UTC(2026, 10, 21, 0, 0, 6));
    // @ts-expect-error ID の頭の集まりに無い種類
    expect(() => newId("nope", clock)).toThrow(TypeError);
  });
});

describe("parseId", () => {
  const valid = "usr_01890a5d-ac96-774b-bcce-b302099a8057";

  it("合う ID を返す", () => {
    expect(parseId("usr", valid)).toBe(valid);
  });

  it.each([
    ["大文字", valid.toUpperCase().replace("USR_", "usr_")],
    ["頭の違い", valid.replace("usr_", "prj_")],
    ["版の数字が 7 でない", "usr_01890a5d-ac96-474b-bcce-b302099a8057"],
    ["変種が 8〜b でない", "usr_01890a5d-ac96-774b-ccce-b302099a8057"],
    ["空", ""],
    ["長すぎる", `${valid}0`],
    ["頭だけ", "usr_"],
  ])("%s は null", (_why, value) => {
    expect(parseId("usr", value)).toBeNull();
  });
});

describe("冪等キー", () => {
  it("UUIDv7 の形で、同じミリ秒でも重ならない", () => {
    const clock = { ...createClock(), epochMs: () => 1_700_000_000_000 };
    const keys = Array.from({ length: 100 }, () => newIdempotencyKey(clock));
    expect(keys[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(new Set(keys).size).toBe(100);
  });
});

describe("PKCE の code_verifier", () => {
  it("base64url の 43 字（RFC 7636 の 43〜128 字の下限）で、呼ぶたびに違う", () => {
    const verifiers = Array.from({ length: 100 }, () => newCodeVerifier());
    for (const v of verifiers) expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Set(verifiers).size).toBe(100);
  });
});

describe("newTokenSecret", () => {
  it("登録の token の秘密の部分の形（32 バイトの base64url、43 字）を作る", () => {
    expect(newTokenSecret()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("呼ぶたびに違う値を作る", () => {
    const secrets = new Set(Array.from({ length: 20 }, () => newTokenSecret()));
    expect(secrets.size).toBe(20);
  });
});

describe("newPhoneNumber", () => {
  it("2 桁の数字で、1 桁の値は 0 で埋める", () => {
    const numbers = Array.from({ length: 2_000 }, newPhoneNumber);
    for (const number of numbers) expect(number).toMatch(/^\d{2}$/);
    expect(numbers.some((number) => number.startsWith("0"))).toBe(true);
  });
});

describe("newConfirmCode", () => {
  it("6 桁の数字を返す", () => {
    for (let i = 0; i < 50; i += 1) expect(newConfirmCode()).toMatch(/^\d{6}$/);
  });
});
