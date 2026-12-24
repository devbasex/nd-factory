import { idFieldsOfShape, isPending, type OperationDef, PROJECT_FIELD } from "@nd-factory/contracts/operation";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import type { Clock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import type { z } from "zod";
import type { OutboxItem } from "./outbox.ts";

// アイテムの共通の組み立て（#28 の設計書の決定 4 の「冪等キーの発行元」）。
// どの送信の経路でも、アイテムを組んで完全なアイテムの形で検査し、冪等キーと件の識別子（localId）を作るのはここだけである

export type BuildInput = {
  operation: string;
  // 入力欄の値
  fields: unknown;
  // ルートの ID（アイテムの項目の名前と値）
  ids: Record<string, string>;
  // 確定を押した時点にフロントが表示していた照合の値
  check?: Record<string, string | number | null>;
};

export type BuildResult =
  | { ok: true; item: Record<string, unknown>; idempotencyKey: string | null; localId: string }
  | { ok: false; issues: z.core.$ZodIssue[] };

type Assembled = { ok: true; item: Record<string, unknown> } | { ok: false; issues: z.core.$ZodIssue[] };

const failure = (message: string, input: unknown): Assembled => ({ ok: false, issues: [{ code: "custom", message, path: [], input }] });

const opOf = (name: string, ops?: readonly OperationDef[]) => (ops ?? (OPERATIONS as readonly OperationDef[])).find((op) => op.name === name);

// 入力欄の値・ルートの ID・照合の値・冪等キーを並べ、操作のアイテムの形で検査する。形の未定の操作は組めない
function assemble(
  op: OperationDef | undefined,
  name: string,
  fields: unknown,
  extra: Record<string, unknown>,
  key: string | null,
): Assembled {
  if (op === undefined) return failure(`操作が無い: ${name}`, fields);
  if (isPending(op.item)) return failure(`アイテムの形が未定: ${name}`, fields);
  if (fields !== undefined && (typeof fields !== "object" || fields === null || Array.isArray(fields))) {
    return failure("入力欄の値がオブジェクトでない", fields);
  }
  const raw = { ...(fields as object | undefined), ...extra, ...(op.idempotencyKey && key !== null ? { idempotency_key: key } : {}) };
  const parsed = op.item.safeParse(raw);
  if (!parsed.success) return { ok: false, issues: parsed.error.issues };
  return { ok: true, item: parsed.data as Record<string, unknown> };
}

export function buildItem(input: BuildInput, d: { clock: Clock; ops?: readonly OperationDef[] }): BuildResult {
  const op = opOf(input.operation, d.ops);
  // キーは操作の定義が冪等キーを持つときだけ、確定のときに 1 度だけ作る
  const idempotencyKey = op?.idempotencyKey === true ? newIdempotencyKey(d.clock) : null;
  const built = assemble(op, input.operation, input.fields, { ...input.ids, ...input.check }, idempotencyKey);
  if (!built.ok) return built;
  return { ok: true, item: built.item, idempotencyKey, localId: newIdempotencyKey(d.clock) };
}

// item を持たない旧形式の、まだ送っていない件を、保存した入力・照合の値・移行の ID・対象の ID から組み直す。
// 冪等キーは件のキーをそのまま使う。対象の ID の項目は、操作の定義の targetId か、アイテムの形の _id で終わる項目のうち
// 入力・照合の値・移行の ID・件のプロジェクトで埋まらない 1 つに入れる。決められなければ組めない
export function rebuildLegacy(
  item: Pick<OutboxItem, "operation" | "targetId" | "projectId" | "input" | "check" | "transfer" | "idempotencyKey">,
  d: { ops?: readonly OperationDef[] },
): { ok: true; item: Record<string, unknown> } | { ok: false } {
  const op = opOf(item.operation, d.ops);
  if (op === undefined || isPending(op.item)) return { ok: false };
  const extra: Record<string, unknown> = {
    ...item.check,
    ...(item.transfer === undefined ? {} : { transfer_id: item.transfer.transferId }),
  };
  const filled = new Set([...Object.keys((item.input as object | null) ?? {}), ...Object.keys(extra)]);
  const open = idFieldsOfShape(op.item).filter((k) => !filled.has(k));
  // 所属先のプロジェクトの ID は、対象の ID の項目でなければ件のプロジェクトから入れる
  const others = open.filter((k) => k !== PROJECT_FIELD);
  const target =
    op.targetId !== null && open.includes(op.targetId)
      ? op.targetId
      : open.length === 1
        ? open[0]!
        : others.length === 1
          ? others[0]!
          : null;
  if (target === null) return { ok: false };
  if (target !== PROJECT_FIELD && open.includes(PROJECT_FIELD) && item.projectId !== null) extra[PROJECT_FIELD] = item.projectId;
  const built = assemble(op, item.operation, item.input, { ...extra, [target]: item.targetId }, item.idempotencyKey);
  return built.ok ? built : { ok: false };
}
