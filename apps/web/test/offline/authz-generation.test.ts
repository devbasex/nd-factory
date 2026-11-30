// @vitest-environment node
import { describe, expect, it } from "vitest";
import { AUTHZ_GENERATION_KEY, bumpGeneration, generationStoreOf, localGeneration } from "../../src/offline/authz-generation.ts";

const storeWith = (value: string | null, fail = false) => {
  const writes: string[] = [];
  const store = generationStoreOf(() => ({
    getItem: (key) => {
      if (fail) throw new Error("denied");
      return key === AUTHZ_GENERATION_KEY ? value : null;
    },
    setItem: (_key, next) => {
      if (fail) throw new Error("denied");
      writes.push(next);
      value = next;
    },
  }));
  return { store, writes };
};

describe("失効の世代", () => {
  it("キーが無ければ世代 0 として読む", () => {
    expect(storeWith(null).store.read()).toBe(0);
    expect(storeWith("12").store.read()).toBe(12);
  });

  it.each([["-1"], ["1.5"], ["abc"], [""], ["99999999999999999999"]])("値 %j は読めない世代（null）にする", (value) => {
    expect(storeWith(value).store.read()).toBeNull();
  });

  it("localStorage が例外を投げれば読めない世代にし、書き込みの失敗は投げない", () => {
    const { store } = storeWith("1", true);
    expect(store.read()).toBeNull();
    expect(() => store.write(2)).not.toThrow();
  });

  it("window の無い環境では読めない世代にする", () => {
    expect(localGeneration().read()).toBeNull();
  });

  it("合図は排他ロックの中で 1 つ進め、数のほかに何も置かない", async () => {
    const { store, writes } = storeWith("3");
    await expect(bumpGeneration(store)).resolves.toBe(4);
    expect(writes).toEqual(["4"]);
    // 読めない世代からは 1 にする
    const broken = storeWith("x");
    await expect(bumpGeneration(broken.store)).resolves.toBe(1);
  });
});
