import { type Capacity, capacityFor } from "./capacity.ts";
import { MAX_ITEMS, maxItemsOf, type OperationDef } from "./operation.ts";

// 要求の本文（アイテムの配列）の検査と、キーの順によらない JSON（docs/nd-factory/detail/contracts.md の「呼び出しの規約」）。
// サーバーの振り分け（packages/core の dispatch）とダミーの送り手（client.ts）が同じ規則で照らすため、ここだけに置く。
// フロントからも読むため、zod と操作の定義のほかを import しない

// 要求全体の誤りの理由のうち、本文で決まるもの（readHttpCall の検査の順）
export type BodyFaultReason = "body_not_json" | "body_not_array" | "body_empty" | "too_many_items" | "duplicate_item";

// 本文の誤り。数の上限を超えたときだけ、今の値・上限・減らし方を持つ
export type BodyFault = { readonly reason: BodyFaultReason; readonly capacity?: Capacity };

// キーの順によらない JSON（同じ対象の重なりと冪等の鍵の fingerprint、同じ冪等の鍵のアイテムの中身の比べに使う）。
// 値が undefined のオブジェクトの項目は、JSON.stringify と同じく書き出さない（項目の省略と undefined の指定を同じ中身とみなす）。
// 本文は JSON.parse を通ればどれだけ深くても受けるため、再帰せずに積みで書き出す（深い入れ子でスタックを使い切らない）
type Piece = { readonly value: unknown } | { readonly text: string };

export function canonicalJson(value: unknown): string {
  const out: string[] = [];
  const stack: Piece[] = [{ value }];
  for (let piece = stack.pop(); piece !== undefined; piece = stack.pop()) {
    if ("text" in piece) {
      out.push(piece.text);
      continue;
    }
    const v = piece.value;
    if (v === null || typeof v !== "object") {
      out.push(JSON.stringify(v) ?? "null");
      continue;
    }
    // 積みは後から出すため、書き出す順の逆に積む
    const parts: Piece[] = [];
    if (Array.isArray(v)) {
      parts.push({ text: "[" });
      v.forEach((element: unknown, i) => {
        if (i > 0) parts.push({ text: "," });
        parts.push({ value: element });
      });
      parts.push({ text: "]" });
    } else {
      const entries = Object.entries(v)
        .filter(([, e]) => e !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      parts.push({ text: "{" });
      entries.forEach(([k, e], i) => {
        parts.push({ text: `${i > 0 ? "," : ""}${JSON.stringify(k)}:` });
        parts.push({ value: e });
      });
      parts.push({ text: "}" });
    }
    for (let i = parts.length - 1; i >= 0; i -= 1) stack.push(parts[i] as Piece);
  }
  return out.join("");
}

// アイテムの指紋。キーの順によらない JSON（canonicalJson）を UTF-8 のバイト列にした SHA-256 を、小文字の 16 進 64 桁で書いたもの。
// API の冪等の鍵の照合（packages/core の dispatch）とダミーの再送の照合（client.ts）が、どちらもこの規則だけを使う。
// このパッケージは zod のほかに依存しないため、ブラウザーと Node の両方に組み込まれた Web Crypto の digest を使い、非同期で返す
export async function itemFingerprintOf(item: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(item)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// 冪等の鍵の照合に使うアイテムの指紋。結果の照会の印（resultOnlyField）と秘密の値（secretFields）を、値の有無によらず除いてから作る。
// 結果の照会は 1 回目と印だけが違うため、除かないと idempotency_key_reused になる。API とダミーの再送の照合は、itemFingerprintOf を直に呼ばずにこれを使う
export async function replayFingerprintOf(op: Pick<OperationDef, "resultOnlyField" | "secretFields">, item: unknown): Promise<string> {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return itemFingerprintOf(item);
  const removed = new Set([op.resultOnlyField, ...op.secretFields]);
  return itemFingerprintOf(Object.fromEntries(Object.entries(item).filter(([name]) => !removed.has(name))));
}

// 同じ対象かを比べる値。操作の定義の同じ対象の決まり（sameTarget）に従う（docs/nd-factory/detail/contracts.md の「同じ対象の重なり」）:
// - アイテムがオブジェクトでないか操作が無い: アイテムそのもの
// - "item": 冪等の鍵を持つ操作ではアイテムから idempotency_key を除いたもの、持たない操作ではアイテムそのもの
//   （冪等の鍵は送り直しを見分ける値で対象を指さない）
// - 項目の並びで、アイテムが並びの項目をすべて持つ: 並びの項目だけを取り出したオブジェクト
//   （同じログイン・同じ行を、照合の値や更新の値だけを変えて 2 回指す要求を、ハンドラーを呼ぶ前に断つ）
// - 項目の並びで、並びの項目のどれかを持たないか値が undefined: "item" と同じ値
//   （並びのどれかの項目を欠くため、並びの項目だけを取り出した値と同じになることは無い）
function targetOf(item: unknown, op: OperationDef | null): unknown {
  if (op === null || item === null || typeof item !== "object" || Array.isArray(item)) return item;
  const record = item as Record<string, unknown>;
  const sameTarget = op.sameTarget;
  if (sameTarget !== "item" && sameTarget.every((name) => Object.hasOwn(record, name) && record[name] !== undefined)) {
    return Object.fromEntries(sameTarget.map((name) => [name, record[name]]));
  }
  if (!op.idempotencyKey) return item;
  const { idempotency_key: _key, ...rest } = record;
  return rest;
}

// 本文の検査の順: 配列でない → 空 → 数の上限 → 同じ対象の重なり（JSON でないは読む所で先に見る）。
// 数の上限は操作の定義が持つ（maxItemsOf）。MCP の入口の arguments.items も dispatch がこの関数で照らし、ダミーの送り手も要求ごとに照らす
export function bodyFaultOf(items: unknown, op: OperationDef | null): BodyFault | null {
  if (!Array.isArray(items)) return { reason: "body_not_array" };
  if (items.length === 0) return { reason: "body_empty" };
  const max = op === null ? MAX_ITEMS : maxItemsOf(op);
  if (items.length > max) return { reason: "too_many_items", capacity: capacityFor("too_many_items", items.length, max) };
  const seen = new Set<string>();
  for (const item of items) {
    const key = canonicalJson(targetOf(item, op));
    if (seen.has(key)) return { reason: "duplicate_item" };
    seen.add(key);
  }
  return null;
}
