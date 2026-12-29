// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { FEATURE_FLAGS, type FeatureFlagName } from "@nd-factory/contracts/feature-flags";
import { UNSERVED_OPERATIONS } from "@nd-factory/contracts/operations";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ROUTE_OPERATIONS } from "../src/routes/route-operations.generated.ts";
import { ITEM_OPERATIONS, itemServed } from "../src/screens/settings/served-items.ts";

// サーバーの側に受けるコードの無い操作（UNSERVED_OPERATIONS）を、フロントから呼べる形で出さない（#958）。
// 一覧そのものの過不足は apps/api/test/api-fn.test.ts が照らす

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
// 受けるコードの無い操作を呼ぶページのファイルと、それを丸ごと隠す設定の項目。新しく呼ぶなら、隠す項目を作ってからここへ足す
const HIDDEN_BY: Readonly<Record<string, string>> = { "screens/me.tsx": "delegations", "screens/usage.tsx": "usage" };
// 受けるコードの無い操作を呼ぶファイルのうち、既定が Off のフィーチャートグルが丸ごと隠すもの。受けるコードができたら外す
const HIDDEN_BY_FLAG: Readonly<Record<string, FeatureFlagName>> = { "screens/me-connectors.tsx": "connectors" };
// 名前を並べるだけで、呼ばないファイル。見本の応答・生成した一覧・隠す項目の定義・書いた後の読み直しの表・端末に写しを置く種類の表
const NOT_CALLING = /^(dummy\/|routes\/route-operations\.generated\.ts$|screens\/settings\/served-items\.ts$|screens\/shared\/stale-reads\.ts$|offline\/snapshot-kinds\.ts$)/;

// フロントが呼べる（ページ一覧の表にある）もの。表に無い操作は、ルートごとのクライアントが送らない（route-client.test.ts）
const ROUTED: ReadonlySet<string> = new Set(Object.values(ROUTE_OPERATIONS).flat());
const CALLABLE = UNSERVED_OPERATIONS.filter((name) => ROUTED.has(name));

/** ソースの中で、操作の名前を値として書いている所。対応表の鍵（"名前":）は呼ぶ所でないので数えない */
const namesIn = (source: string): string[] => CALLABLE.filter((name) => new RegExp(`["'\`]${name.replace(".", "\\.")}["'\`](?!\\s*:)`).test(source));

describe("サーバーの側の無い操作", () => {
  afterEach(() => {
    vi.doUnmock("@nd-factory/contracts/operations");
    vi.resetModules();
  });

  it("ページのコードが呼ぶのは、隠した設定の項目か、既定が Off のトグルの中だけ", () => {
    const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file) && !NOT_CALLING.test(file));
    const calls = files.flatMap((file) => namesIn(readFileSync(`${SRC}${file}`, "utf8")).map((name) => ({ file, name })));
    expect(calls.length).toBeGreaterThan(0);
    expect(Object.values(HIDDEN_BY_FLAG).map((flag) => FEATURE_FLAGS[flag].defaultValue)).not.toContain(true);
    expect(calls.filter(({ file, name }) => HIDDEN_BY_FLAG[file] === undefined && !(ITEM_OPERATIONS[HIDDEN_BY[file] ?? ""] ?? []).some((hidden) => hidden === name))).toEqual([]);
  });

  it("呼ぶ操作が 1 つでも残る項目は出さず、ほかの項目は出す", () => {
    expect(["delegations", "usage", "profile", "audit"].map(itemServed)).toEqual([false, false, true, true]);
  });

  it("一覧から外すと、その項目だけが出る", async () => {
    vi.resetModules();
    vi.doMock("@nd-factory/contracts/operations", () => ({ UNSERVED_OPERATIONS: UNSERVED_OPERATIONS.filter((name) => !name.startsWith("delegations.")) }));
    const fresh = await import("../src/screens/settings/served-items.ts");
    expect(["delegations", "usage"].map(fresh.itemServed)).toEqual([true, false]);
  });
});
