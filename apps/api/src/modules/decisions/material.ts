import { gunzipSync, gzipSync } from "node:zlib";
import { type ApprovalMaterial, approvalMaterial, MATERIAL_PART_BYTES, MATERIAL_SUMMARY_MAX, materialPartCodec, type MaterialPartRow } from "@nd-factory/contracts/rows/decisions";
import type { Db } from "@nd-factory/core/db";
import { redact } from "@nd-factory/core/redact";
import { loadAll } from "../projects/rows.ts";
import { cleanMarkdown, cleanText } from "./urls.ts";

// 承認資料の掃除と、表への置き方（docs/nd-factory/detail/decisions.md の「承認資料」）

const FINDING_MAX = 4_000;

// 掃除は文を長くしうる（替えた文字と、Markdown の逃がしの記号）。上限に収まるまで元の文を切って掃除し直す
export function fitted(text: string, max: number, clean: (text: string) => string): { readonly text: string; readonly cut: boolean } {
  let size = text.length;
  let out = clean(text);
  while (out.length > max) {
    size = Math.min(max, Math.floor(size * 0.9));
    out = clean(text.slice(0, size));
  }
  return { text: out, cut: size < text.length };
}

/** 伏せ字をもう一度通し、条件を外れた URL を替える。要約と指摘は Markdown、ほかは平文として扱う */
export function cleanMaterial(raw: ApprovalMaterial): ApprovalMaterial {
  const material = redact(raw) as ApprovalMaterial;
  const plain = (text: string, max: number): string => fitted(text, max, cleanText).text;
  const line = (text: string): string => plain(text, 2_000);
  const orNull = (text: string | null): string | null => (text === null ? null : line(text));
  const { design_review: review, merge } = material;
  const summary = material.summary === null ? null : fitted(material.summary, MATERIAL_SUMMARY_MAX, cleanMarkdown);
  return {
    summary: summary?.text ?? null,
    design_review:
      review === null
        ? null
        : {
            ...review,
            skipped: orNull(review.skipped),
            findings: review.findings.map((f) => ({ severity: plain(f.severity, 32), aspect: plain(f.aspect, 64), path: plain(f.path, 500), line: f.line, body: fitted(f.body, FINDING_MAX, cleanMarkdown).text })),
          },
    diff: material.diff === null ? null : cleanText(material.diff),
    merge:
      merge === null
        ? null
        : {
            pulls: merge.pulls.map(line),
            head: merge.head === null ? null : plain(merge.head, 64),
            into: orNull(merge.into),
            deploys_checked: merge.deploys_checked.map(line),
            risks: merge.risks.map(line),
            reask: orNull(merge.reask),
          },
    unknown_fields: material.unknown_fields.map((name) => plain(name, 100)),
    truncated: summary?.cut && !material.truncated.includes("summary") ? [...material.truncated, "summary"] : material.truncated,
  };
}

/** 資料を gzip で縮め、1 行の上限に収まる切れ端にする */
export function materialParts(approvalId: string, material: ApprovalMaterial): Omit<MaterialPartRow, "incarnation" | "schema_version">[] {
  const bytes = gzipSync(JSON.stringify(material));
  return Array.from({ length: Math.ceil(bytes.length / MATERIAL_PART_BYTES) }, (_, part) => ({
    approval_id: approvalId,
    part,
    body: new Uint8Array(bytes.subarray(part * MATERIAL_PART_BYTES, (part + 1) * MATERIAL_PART_BYTES)),
  }));
}

export async function readMaterial(db: Db, approvalId: string): Promise<ApprovalMaterial> {
  const parts = await loadAll<MaterialPartRow>(db, materialPartCodec, `APPROVAL#${approvalId}`, "MATERIAL#", "decisions");
  return approvalMaterial.parse(JSON.parse(gunzipSync(Buffer.concat(parts.map((p) => p.row.body))).toString("utf8")));
}
