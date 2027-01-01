import { describe, expect, it } from "vitest";
import { z } from "zod";
import { countFront, isFrontMismatch } from "../src/front-check.ts";
import { FRONT_DIGEST_VERSION, FRONT_STATE_TARGETS, queueDigest, statusDigest } from "../src/front-states.ts";
import { type LocalSessionStatus, localSessionStatusView } from "../src/local-session-status.ts";
import type { FrontCandidate } from "../src/rows/local/front-watches.ts";
import { sessionQueue, type SessionQueue } from "../src/rows/local/session-queues.ts";
import { sha256HexOf } from "../src/sha256.ts";
import { FULL_QUEUE, FULL_STATUS } from "./fixtures/front-states.ts";

// 照らし（docs/nd-factory/detail/decisions.md の「食い違いの照らし」）の、15 分ごとの対象と要約値

type Node = { readonly properties?: Record<string, Node>; readonly items?: Node; readonly anyOf?: readonly Node[]; readonly oneOf?: readonly Node[] };
/** 形が持つ項目の場所（配列の中は [] で表す） */
const pathsOf = ({ properties = {}, items, anyOf = [], oneOf = [] }: Node, at = ""): string[] => [
  ...Object.entries(properties).flatMap(([name, node]) => [`${at}.${name}`, ...pathsOf(node, `${at}.${name}`)]),
  ...(items === undefined ? [] : pathsOf(items, `${at}[]`)),
  ...[...anyOf, ...oneOf].flatMap((node) => pathsOf(node, at)),
];
const fieldsOf = (schema: z.ZodType): string[] => [...new Set(pathsOf(z.toJSONSchema(schema, { io: "input" }) as Node))].sort();

/** 値の中の項目を 1 つずつ外したもの。場所の名前と組にする */
function without(value: unknown, at = ""): [string, unknown][] {
  if (typeof value !== "object" || value === null) return [];
  if (Array.isArray(value)) return value.flatMap((item, n) => without(item, `${at}[]`).map(([path, changed]): [string, unknown] => [path, value.with(n, changed)]));
  return Object.entries(value).flatMap(([name, inner]) => {
    const { [name]: _dropped, ...rest } = value as Record<string, unknown>;
    return [[`${at}.${name}`, rest], ...without(inner, `${at}.${name}`).map(([path, changed]): [string, unknown] => [path, { ...value, [name]: changed }])];
  });
}

const SHAPES = [
  // API が付ける since と、前の値を残す title は比べない。items と runs が無い計画は、形に合わない
  { name: "計画と実行", schema: sessionQueue, full: FULL_QUEUE as unknown, digest: (value: unknown) => queueDigest(value as SessionQueue), ignored: [".items[].since", ".items[].title", ".runs[].since", ".runs[].title"], required: [".items", ".runs"] },
  { name: "会話の状態", schema: localSessionStatusView, full: FULL_STATUS as unknown, digest: (value: unknown) => statusDigest(value as LocalSessionStatus), ignored: [".updated_at"], required: [] },
] as const;

describe("要約値", () => {
  it.each(SHAPES)("$name は、決めた項目のほかは、どの項目が違っても違う値になる", ({ schema, full, digest, ignored, required }) => {
    const isRequired = (path: string): boolean => (required as readonly string[]).includes(path);
    const changed = without(full);
    // 見本が、形の持つすべての項目を持つ
    expect([...new Set(changed.map(([path]) => path))].sort()).toEqual(fieldsOf(schema));
    const same = changed.filter(([path, value]) => !isRequired(path) && digest(value) === digest(full)).map(([path]) => path);
    expect(same.sort()).toEqual([...ignored]);
  });

  it("項目の順と、値の無い項目では変わらない", () => {
    const turned = Object.fromEntries(Object.entries(FULL_QUEUE).reverse()) as SessionQueue;
    expect(queueDigest({ ...turned, rest: FULL_QUEUE.rest })).toBe(queueDigest(FULL_QUEUE));
    const { order: _order, ...plain } = FULL_QUEUE;
    expect(queueDigest({ ...plain, order: undefined })).toBe(queueDigest(plain));
  });

  it("会話の状態は、サーバーが落とす項目を持っていても、行に残る値と同じになる", () => {
    expect(statusDigest({ ...FULL_STATUS, cost_usd: 1, model: { ...FULL_STATUS.model, secret: "x" } } as LocalSessionStatus)).toBe(statusDigest(FULL_STATUS));
  });

  // 項目の一覧が変わったのに版が同じだと、項目を知らない側との違いを食い違いと数え続ける。落ちたら FRONT_DIGEST_VERSION を上げ、新しい版の行を足す
  it("作り方の版は、項目の一覧ごとに決まる", () => {
    const FIELDS: Readonly<Record<number, string>> = { 1: "5c02ddd9919675b3" };
    expect(sha256HexOf(JSON.stringify(SHAPES.map(({ schema }) => fieldsOf(schema)))).slice(0, 16)).toBe(FIELDS[FRONT_DIGEST_VERSION]);
  });
});

describe("待ってよい長さ", () => {
  it.each(Object.values(FRONT_STATE_TARGETS))("$name は、15 分ごとの 2 回目で食い違いになる", (target) => {
    const seen = { ref: "queue", session_id: "ses_01890a5d-ac96-774b-bcce-000000000001", reason: "differs" } as const;
    const first: FrontCandidate = countFront(target, null, seen, 0);
    expect([isFrontMismatch(first), isFrontMismatch(countFront(target, first, seen, 15 * 60_000))]).toEqual([false, true]);
  });
});
