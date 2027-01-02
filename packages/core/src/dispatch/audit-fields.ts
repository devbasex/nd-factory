import type { OperationDef } from "@nd-factory/contracts/operation";
import type { AuditResult } from "../audit.ts";
import type { ItemAuthz, ProjectId } from "../authorize.ts";
import type { ItemResult } from "../idempotency.ts";
import type { Id } from "../ids.ts";
import type { DispatchResult, HandlerOutput } from "./types.ts";

// 監査の記録の行に書く結果・対象・事実を、要求と要素の結果から組む。行を書くことは dispatch.ts が持つ

export function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function itemAuditResult(result: ItemResult): AuditResult {
  if (result.ok) return { outcome: "ok", status: 200, reasons: [] };
  return { outcome: "rejected", status: typeof result["status"] === "number" ? result["status"] : 0, reasons: typeof result["reason"] === "string" ? [result["reason"]] : [] };
}

export function summaryResult(result: DispatchResult): AuditResult {
  if (result.kind === "problem") return { outcome: "rejected", status: result.status, reasons: result.reason === null ? [] : [result.reason] };
  const reasons = [...new Set(result.items.flatMap((r) => (!r.ok && typeof r["reason"] === "string" ? [r["reason"]] : [])))];
  return { outcome: result.items.every((r) => r.ok) ? "ok" : "partial", status: 200, reasons };
}

const isRefusedStatus = (status: number): boolean => status >= 400 && status < 500;
export const isRefusedItem = (result: ItemResult): boolean => isRefusedStatus(itemAuditResult(result).status);

// 断っただけの要求か。書く操作は、1 つでも通るか失敗（5xx）した要素があれば、変えたかもしれないので当てない
export function isRefusedRequest(op: OperationDef | null, result: DispatchResult): boolean {
  if (result.kind === "problem") return isRefusedStatus(result.status);
  return op?.access === "read" ? result.items.some(isRefusedItem) : result.items.length > 0 && result.items.every(isRefusedItem);
}

// 要約の行の対象の ID の元。許した鍵（op.auditKeys）ごとに要素の値を集める（行へは ID の形の値だけを auditItem が写す）
export function summaryTargets(op: OperationDef | null, items: readonly unknown[]): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const key of op?.auditKeys ?? []) {
    const values = items.flatMap((item) => {
      const value = record(item)[key];
      return Array.isArray(value) ? value : value === undefined ? [] : [value];
    });
    if (values.length > 0) out[key] = values;
  }
  return out;
}

// 要約の行の置き場。見られたプロジェクトが 1 つに決まるときだけ、その区切りに置く。本人にだけ見せる対象は、ほかの対象があれば数えず、
// それだけの要求なら持ち主の区切りに置く
type SummaryPlace = { readonly projectId: ProjectId; readonly ownerId: Id<"usr"> | undefined };
export function summaryPlace(authz: readonly (ItemAuthz | undefined)[]): SummaryPlace | null {
  const allowed = authz.flatMap((a) => (a?.decision === "allow" && a.projectId !== null ? [{ projectId: a.projectId, ownerId: a.ownerId }] : []));
  const shared = allowed.filter((a) => a.ownerId === undefined);
  const [first, ...others] = shared.length > 0 ? shared : allowed;
  return first !== undefined && others.every((a) => a.projectId === first.projectId && a.ownerId === first.ownerId) ? first : null;
}

// 要素の記録の対象の ID の元。作る操作の対象は要素に無いため、成功の結果の item も見る（行へは許した鍵の ID だけが写る）
export const elementTargets = (item: unknown, result: ItemResult): Record<string, unknown> => ({ ...(result.ok ? record(result["item"]) : {}), ...record(item) });

// 値の無い列を落とす。記録の省ける列は、undefined を持たせずに列ごと省く
export const definedOnly = <T extends object>(fields: T) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };

type OkAudit = { readonly [K in "auditSetting" | "auditSettings" | "auditSaas" | "auditGithub" | "auditBrowser" | "auditContextExtension" | "auditPlugin" | "auditFeature" | "auditSecretView"]: HandlerOutput[K] };

// 成功した要素の記録だけに残す事実。断った要素でも残すもの（多要素認証のできごと）は partOf が足す
export const okFactsOf = (h: OkAudit) => ({
  setting: h.auditSetting,
  settings: h.auditSettings,
  saas: h.auditSaas,
  github: h.auditGithub,
  browser: h.auditBrowser,
  contextExtension: h.auditContextExtension,
  plugin: h.auditPlugin,
  feature: h.auditFeature,
  secretView: h.auditSecretView,
});
