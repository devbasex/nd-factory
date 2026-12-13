import { createHash } from "node:crypto";
import type { ApprovalRequest, WatchedLane } from "@nd-factory/contracts/machine-endpoint";
import type { designFinding} from "@nd-factory/contracts/rows/decisions";
import { type ApprovalMaterial, approvalMaterial, MATERIAL_DIFF_MAX, MATERIAL_SUMMARY_MAX } from "@nd-factory/contracts/rows/decisions";
import { redact } from "@nd-factory/core/redact";
import { z } from "zod";

// 承認を待つ課題の `approval`（`ndf run --status`）から、要約値と、サーバーへ送る承認資料を作る
// （docs/nd-factory/detail/decisions.md の「承認資料」）

/** 承認資料 1 件。`digest` は切る前・伏せ字の前の値から計算する */
export type Approval = Pick<ApprovalRequest, "issue" | "step" | "what" | "digest" | "material">;

const WHAT_MAX = 200;
const LINE_MAX = 2_000;
const FINDING_MAX = 4_000;
const FINDINGS_MAX = 50;

/** 鍵の順によらず同じになる JSON */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}

/** 要約値。`approval` の全体が入るので、知らない項目が変わっても変わる。費用と CI の結果は `approval` の外にあり、入らない */
const digestOf = (issue: number, step: string, approval: object): string => createHash("sha256").update(canonical({ issue, step, approval })).digest("hex");

/** 上限で切る。サロゲートペアの片方を残さない */
export const cut = (text: string, max: number): string => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");

/** UTF-8 のバイト数の上限で切る。文字の途中では切らない */
const cutBytes = (text: string, max: number): string => new TextDecoder().decode(new TextEncoder().encode(text).subarray(0, max), { stream: true });

const text = z.string();
const lines = z.array(text);
const review = z.union([
  z.looseObject({ skipped: text }),
  z.looseObject({ rounds: z.int().min(0), findings: z.array(z.looseObject({ severity: text, aspect: text, path: text, line: z.int().min(0).nullish(), body: text })) }),
]);

/** 待っている承認の資料。`approval` が読めない形なら null */
export function approvalOf(issue: number, step: string, raw: unknown): Approval | null {
  const approval = z.looseObject({ what: text.min(1) }).safeParse(raw).data;
  if (approval === undefined) return null;
  // 切ってから伏せると、秘密の形が崩れて伏せ字に当たらない
  const { what, pr: _pr, ...fields } = redact(approval) as typeof approval;
  const truncated = new Set<string>();
  const known = new Set<string>();
  const read = <T, U>(name: string, shape: z.ZodType<T>, take: (value: T) => U): U | null => {
    const parsed = shape.safeParse(fields[name]);
    if (!parsed.success) return null;
    known.add(name);
    return take(parsed.data);
  };
  const capped = (name: string, max: number, by = cut) => (value: string): string => {
    const out = by(value, max);
    if (out.length < value.length) truncated.add(name);
    return out;
  };
  const list = (name: string, max: number): string[] | null =>
    read(name, lines, (values) => {
      if (values.length > max) truncated.add(name);
      return values.slice(0, max).map(capped(name, LINE_MAX));
    });

  const summary = read("summary", text, capped("summary", MATERIAL_SUMMARY_MAX));
  const diff = read("diff", text, capped("diff", MATERIAL_DIFF_MAX, cutBytes));
  const design_review = read("design_review", review, (value): ApprovalMaterial["design_review"] => {
    const clip = capped("design_review", LINE_MAX);
    if ("skipped" in value) return { skipped: clip(value.skipped as string), rounds: null, findings: [] };
    const found = value as Extract<typeof value, { findings: unknown }>;
    if (found.findings.length > FINDINGS_MAX) truncated.add("design_review");
    return {
      skipped: null,
      rounds: found.rounds,
      findings: found.findings.slice(0, FINDINGS_MAX).map((f): z.infer<typeof designFinding> => ({ severity: cut(f.severity, 32), aspect: cut(f.aspect, 64), path: cut(f.path, 500), line: f.line ?? null, body: capped("design_review", FINDING_MAX)(f.body) })),
    };
  });
  const pulls = list("pulls", 100);
  const head = read("head", text.max(64), (value) => value);
  const into = read("into", text, capped("into", LINE_MAX));
  const deploys = list("deploys_checked", 100);
  const risks = list("risks", 200);
  const reask = read("reask", text, capped("reask", LINE_MAX));
  const isMerge = [pulls, head, into, deploys, risks, reask].some((value) => value !== null);

  const material = approvalMaterial.safeParse({
    summary,
    design_review,
    diff,
    merge: isMerge ? { pulls: pulls ?? [], head, into, deploys_checked: deploys ?? [], risks: risks ?? [], reask } : null,
    // 形の違う項目も、知らない項目と同じく名前だけを出す
    unknown_fields: Object.keys(fields).filter((name) => name !== "" && !known.has(name) && fields[name] !== null).slice(0, 50).map((name) => cut(name, 100)),
    truncated: [...truncated],
  });
  return material.success ? { issue, step, what: cut(what, WHAT_MAX), digest: digestOf(issue, step, raw as object), material: material.data } : null;
}

/** サーバーが求める承認資料のうち、今もその承認で待っているものの最初の 1 件 */
export function approvalDue(lanes: readonly WatchedLane[], statuses: readonly { readonly repository: string | null; readonly approvals: readonly Approval[] }[]): ApprovalRequest | null {
  for (const lane of lanes) {
    const status = statuses.find((s) => s.repository?.toLowerCase() === lane.repository.toLowerCase());
    for (const issue of lane.approvals_wanted ?? []) {
      const approval = status?.approvals.find((a) => a.issue === issue);
      if (approval !== undefined) return { lane_id: lane.lane_id, generation: lane.generation, ...approval };
    }
  }
  return null;
}
