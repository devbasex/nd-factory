import { STEPPING_STONE_KEY } from "@nd-factory/contracts/release-files";
import { SUPERSEDED_WEB_FILES_KEY, WEB_FILE_RETENTION_DAYS, WEB_FILES_KEY } from "@nd-factory/contracts/web-files";
import type { DeleteObjectsCommand} from "@aws-sdk/client-s3";
import { type S3Client } from "@aws-sdk/client-s3";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { purgeWebFiles, type WebFileStore } from "../../src/modules/web-files/purge.ts";
import { createWebFileStore } from "../../src/modules/web-files/store.ts";

// フロントの置き場の古い版のファイルを消す処理（docs/nd-factory/detail/app-stack.md の「フロントの古い版のファイルを消す」。#2710）

const DAY = 86_400_000;
const START = Date.parse("2026-12-01T02:00:00Z");
const RUNTIME = "downloads/nd-runtime-aaaaaaaaaaaa.mjs";

// 置き場の代わり。反映は、前の版のファイルを消さずに、今の版のファイルと一覧を置く
function world() {
  const objects = new Map<string, { modifiedMs: number; body: string }>();
  let nowMs = START;
  const released = { runtimeRelease: "", channelDev: "" };
  const put = (key: string, body = "") => objects.set(key, { modifiedMs: nowMs, body });
  const store: WebFileStore = {
    list: async () => [...objects].map(([key, { modifiedMs }]) => ({ key, modifiedMs })),
    readJson: async (key) => JSON.parse(objects.get(key)?.body ?? "null") as unknown,
    readText: async (key) => objects.get(key)?.body ?? null,
    writeJson: async (key, value) => void put(key, JSON.stringify(value)),
    remove: async (keys) => keys.forEach((key) => objects.delete(key)),
  };
  return {
    objects,
    released,
    put,
    deploy: (...files: string[]) => {
      const all = ["index.html", WEB_FILES_KEY, ...files];
      for (const key of all) put(key, key === WEB_FILES_KEY ? JSON.stringify({ files: all }) : "");
    },
    purgeAfter: async (days: number) => {
      nowMs += days * DAY;
      await purgeWebFiles({ store, released, clock: createClock(() => nowMs), log: createLogger({ request_id: "scheduled", fn: "test", endpoint: "scheduled" }, () => {}) });
    },
    has: (key: string) => objects.has(key),
  };
}

describe("古い版のファイルを消す", () => {
  it("前の版のファイルは、置き換わってから残す期間の間は残り、過ぎると消える", async () => {
    const w = world();
    w.deploy("assets/old.js");
    // 置いてから長くたった後に置き換わっても、置き換わった時から数える
    await w.purgeAfter(100);
    w.deploy("assets/new.js");
    await w.purgeAfter(0);
    await w.purgeAfter(WEB_FILE_RETENTION_DAYS - 1);
    expect(w.has("assets/old.js")).toBe(true);
    await w.purgeAfter(1);
    expect(w.has("assets/old.js")).toBe(false);
    expect(w.has("assets/new.js")).toBe(true);
  });

  it("今の版のファイルと配布物は、中身の変わらないまま期間を過ぎても消えない", async () => {
    const w = world();
    w.deploy("assets/same.js", RUNTIME);
    for (let i = 0; i < 5; i += 1) await w.purgeAfter(WEB_FILE_RETENTION_DAYS);
    for (const key of ["index.html", WEB_FILES_KEY, "assets/same.js", RUNTIME, SUPERSEDED_WEB_FILES_KEY]) expect(w.has(key), key).toBe(true);
  });

  it("Release Manifest と、通し番号を取った印は、いつまでも消えない（#3068）", async () => {
    const w = world();
    w.put("releases/claims/1.json");
    w.put("releases/1.jws");
    w.deploy();
    for (let i = 0; i < 3; i += 1) await w.purgeAfter(WEB_FILE_RETENTION_DAYS);
    expect([w.has("releases/claims/1.json"), w.has("releases/1.jws")]).toEqual([true, true]);
  });

  it("踏み台の版のファイルは、番号の形が替わって一覧を書かなくなった後も、いつまでも消えない（#3069）", async () => {
    const w = world();
    const stone = ["downloads/nd-runtime-bbbbbbbbbbbb.mjs", "downloads/nd-runtime-container-bbbbbbbbbbbb.mjs"];
    w.deploy(RUNTIME, STEPPING_STONE_KEY);
    w.deploy(...stone, STEPPING_STONE_KEY);
    w.put(STEPPING_STONE_KEY, JSON.stringify({ files: stone }));
    w.deploy("downloads/nd-runtime-cccccccccccc.mjs");
    for (let i = 0; i < 3; i += 1) await w.purgeAfter(WEB_FILE_RETENTION_DAYS);
    expect([...stone, STEPPING_STONE_KEY].map(w.has)).toEqual([true, true, true]);
    // 踏み台でなくなった前の版は、ほかのファイルと同じに消える
    expect(w.has(RUNTIME)).toBe(false);
  });

  it("配っている 2 つのマニフェストが指す配布物は、今の版と踏み台の一覧のどちらに無くても消えない（#3497）", async () => {
    const jws = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
    const part = (digit: string) => ({ sha256: digit.repeat(64) });
    const files = (body: string, container: string) => [`downloads/nd-runtime-${body.repeat(12)}.mjs`, `downloads/nd-runtime-container-${container.repeat(12)}.mjs`];
    const w = world();
    // 踏み台の版（b・c）と、中身が変わらずに引き継いだ前の dev の版（d・e）
    w.deploy(...files("b", "c"), ...files("d", "e"), RUNTIME);
    w.deploy("downloads/nd-runtime-ffffffffffff.mjs");
    w.put("releases/7.jws", jws({ components: { runtime: part("d"), runtime_container: part("e") } }));
    Object.assign(w.released, { runtimeRelease: `2026.1231.2359,${jws({ ...part("b"), container: part("c") })}`, channelDev: "7" });
    for (let i = 0; i < 3; i += 1) await w.purgeAfter(WEB_FILE_RETENTION_DAYS);
    expect([...files("b", "c"), ...files("d", "e")].map(w.has)).toEqual([true, true, true, true]);
    expect(w.has(RUNTIME)).toBe(false);
  });

  it.each([
    ["指し先の Release Manifest が無い", { channelDev: "7" }],
    ["踏み台のマニフェストを読めない", { runtimeRelease: "2026.1231.2359,broken" }],
  ])("%sなら失敗し、何も消さない（#3497）", async (_, released) => {
    const w = world();
    w.deploy();
    w.put("assets/old.js");
    w.put(SUPERSEDED_WEB_FILES_KEY, JSON.stringify({ "assets/old.js": START }));
    Object.assign(w.released, released);
    await expect(w.purgeAfter(100)).rejects.toThrow();
    expect(w.has("assets/old.js")).toBe(true);
  });

  it("踏み台の一覧の形が壊れていれば失敗し、何も消さない（#3069）", async () => {
    const w = world();
    w.deploy();
    w.put("assets/old.js");
    w.put(SUPERSEDED_WEB_FILES_KEY, JSON.stringify({ "assets/old.js": START }));
    w.put(STEPPING_STONE_KEY, JSON.stringify({ files: [] }));
    await expect(w.purgeAfter(100)).rejects.toThrow();
    expect(w.has("assets/old.js")).toBe(true);
  });

  it("前の版へ戻したファイルは残り、もう一度置き換わった時から数え直す", async () => {
    const w = world();
    w.deploy("assets/a.js");
    w.deploy("assets/b.js");
    await w.purgeAfter(0);
    await w.purgeAfter(WEB_FILE_RETENTION_DAYS - 1);
    w.deploy("assets/a.js");
    await w.purgeAfter(2);
    expect(w.has("assets/a.js")).toBe(true);
    w.deploy("assets/b.js");
    await w.purgeAfter(0);
    await w.purgeAfter(WEB_FILE_RETENTION_DAYS - 1);
    expect(w.has("assets/a.js")).toBe(true);
  });

  it("一覧がまだ古い間に置き直されたファイルを、前に置き換わった時刻で消さない", async () => {
    const w = world();
    w.deploy("assets/a.js");
    w.deploy("assets/b.js");
    await w.purgeAfter(0);
    await w.purgeAfter(WEB_FILE_RETENTION_DAYS - 1);
    w.put("assets/a.js");
    await w.purgeAfter(1);
    expect(w.has("assets/a.js")).toBe(true);
  });

  it.each([
    ["無ければ", null],
    ["index.html を持たなければ", JSON.stringify({ files: [] })],
  ])("今の版の一覧が%s失敗し、何も消さない", async (_name, body) => {
    const w = world();
    w.deploy("assets/a.js");
    w.put(SUPERSEDED_WEB_FILES_KEY, JSON.stringify({ "assets/a.js": START }));
    if (body === null) w.objects.delete(WEB_FILES_KEY);
    else w.put(WEB_FILES_KEY, body);
    const before = w.objects.size;
    await expect(w.purgeAfter(100)).rejects.toThrow();
    expect(w.objects.size).toBe(before);
  });
});

describe("置き場へのつなぎ", () => {
  it("1,000 件ずつに分けて消し、消せないものが返れば失敗する", async () => {
    const sizes: number[] = [];
    const client = (errors: object[]) => ({ send: async (command: DeleteObjectsCommand) => (sizes.push(command.input.Delete?.Objects?.length ?? 0), { Errors: errors }) }) as unknown as S3Client;
    const keys = Array.from({ length: 1001 }, (_, i) => `assets/${i}.js`);
    await createWebFileStore(client([]), "amzn-s3-demo-bucket").remove(keys);
    expect(sizes).toEqual([1000, 1]);
    await expect(createWebFileStore(client([{ Code: "AccessDenied" }]), "amzn-s3-demo-bucket").remove(["a"])).rejects.toThrow("AccessDenied");
  });
});
