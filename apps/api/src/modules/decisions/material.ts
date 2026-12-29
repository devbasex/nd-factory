import { gunzipSync, gzipSync } from "node:zlib";
import { type ApprovalMaterial, approvalMaterial, type AskMaterial, clipAskExcerpt, DESIGN_DIFF_MAX, MATERIAL_PART_BYTES, MATERIAL_SUMMARY_MAX, materialPartCodec, type MaterialPartRow, PULL_TITLE_MAX, RELAY_DECIDE_MAX, RELAY_DOCUMENT_NOTE_MAX, RELAY_DOCUMENT_TITLE_MAX, RELAY_PART_FIRST, RELAY_PATH_MAX, RELAY_POINT_MAX, RELAY_SUMMARY_MAX, RELAY_TITLE_MAX, type RelayContent, type RelayEvidence, type RelayMaterial, relayMaterial, type VerifyMaterial } from "@nd-factory/contracts/rows/decisions";
import type { Db } from "@nd-factory/core/db";
import { redact } from "@nd-factory/core/redact";
import { loadAll } from "../projects/rows.ts";
import { cleanMarkdown, cleanText, isAllowedUrl } from "./urls.ts";

// 承認資料の掃除と、表への置き方（docs/nd-factory/detail/decisions.md の「承認資料」）

const FINDING_MAX = 4_000;
type Finding = NonNullable<ApprovalMaterial["design_review"]>["findings"][number];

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

/** 根拠の掃除。抜粋はもう一度伏せ字を通して上限で切り、どの文の URL も条件で替え、GitHub で開くリンクは条件に合うものだけを残す。before は伏せ字の前の根拠、onCut は上限で切ったときに呼ぶ */
function cleanEvidence<E extends AskMaterial["evidence"][number] | RelayEvidence>(e: E, before: string | undefined, onCut: () => void = () => {}): E {
  const line = (text: string, max: number): string => {
    const out = fitted(text, max, cleanText);
    if (out.cut) onCut();
    return out.text;
  };
  const orNull = (text: string | null): string | null => (text === null ? null : line(text, 2_000));
  const { excerpt, clipped } = clipAskExcerpt(cleanText(e.excerpt));
  if (clipped) onCut();
  return {
    ...e,
    ref: line(e.ref, 500),
    command: orNull(e.command),
    note: orNull(e.note),
    url: e.url !== null && isAllowedUrl(e.url) ? e.url : null,
    excerpt,
    clipped: e.clipped || clipped,
    redacted: e.redacted || e.excerpt !== before,
  };
}

/** 平文の 1 項目を掃除する関数。上限で切ったら、項目の名前を onCut に渡す。名前は nd ランタイム（session-asks.ts）が付けるものと同じ */
const lineCleaner = (onCut: (name: string) => void) => (name: string, text: string, max = 2_000): string => {
  const out = fitted(text, max, cleanText);
  if (out.cut) onCut(name);
  return out.text;
};

/** 判断資料の掃除。抜粋はもう一度伏せ字を通して上限で切り、どの文の URL も条件で替え、GitHub で開くリンクは条件に合うものだけを残す。上限で切った項目の名前を onCut に渡す */
function cleanAsk(raw: AskMaterial, onCut: (name: string) => void): AskMaterial {
  const line = lineCleaner(onCut);
  const orNull = (name: string, text: string | null): string | null => (text === null ? null : line(name, text));
  const ask = redact(raw) as AskMaterial;
  return {
    ...ask,
    source: line("source", ask.source, 100),
    question: line("question", ask.question),
    blocked: line("blocked", ask.blocked),
    findings: ask.findings.map((finding) => line("findings", finding)),
    evidence: ask.evidence.map((e, i) => cleanEvidence(e, raw.evidence[i]?.excerpt, () => onCut(e.kind === "link" ? "links" : "evidence"))),
    options: ask.options.map((o) => ({ ...o, changes: line("options", o.changes), compare: o.compare.map((c) => ({ name: line("compare", c.name, 100), value: line("compare", c.value) })), sample: o.sample === null ? null : line("sample", o.sample, 4_000) })),
    recommendation: { ...ask.recommendation, reason: line("recommendation", ask.recommendation.reason) },
    changes_if: orNull("changes_if", ask.changes_if),
    reversible: orNull("reversible", ask.reversible),
  };
}

/** 読む資料の中身の掃除（#1506）。題とパスの URL を条件で替える（伏せ字は資料の全体に通してある） */
function cleanContent(content: RelayContent): RelayContent {
  if (content.kind === "file" || content.kind === "unavailable") return content;
  const title = fitted(content.title, PULL_TITLE_MAX, cleanText).text;
  if (content.kind === "issue") return { ...content, title };
  const files = content.changes.files.map((file) => ({ ...file, path: fitted(file.path, RELAY_PATH_MAX, cleanText).text }));
  return { ...content, title, changes: { ...content.changes, files } };
}

/** 取り次ぎの資料の掃除（#1385）。文と選択肢は伏せ字を通し、URL を条件で替える。根拠は判断資料と同じく掃除する */
export function cleanRelay(raw: RelayMaterial): RelayMaterial {
  const line = (text: string): string => fitted(text, 2_000, cleanText).text;
  const label = (text: string): string => fitted(text, 200, cleanText).text;
  const relay = redact(raw) as RelayMaterial;
  const { decide, points, summary, no_mock } = relay;
  return {
    ...relay,
    title: fitted(relay.title, RELAY_TITLE_MAX, cleanText).text,
    ...(decide === undefined ? {} : { decide: fitted(decide, RELAY_DECIDE_MAX, cleanText).text }),
    ...(points === undefined ? {} : { points: points.map((point) => fitted(point, RELAY_POINT_MAX, cleanText).text) }),
    ...(summary === undefined ? {} : { summary: fitted(summary, RELAY_SUMMARY_MAX, cleanText).text }),
    ...(no_mock === undefined ? {} : { no_mock: fitted(no_mock, RELAY_DOCUMENT_NOTE_MAX, cleanText).text }),
    options: relay.options.map((o) => ({ ...o, label: label(o.label), description: line(o.description) })),
    recommendation: { option: label(relay.recommendation.option), reason: line(relay.recommendation.reason) },
    evidence: relay.evidence.map((e, i) => {
      const cleaned = cleanEvidence(e, raw.evidence[i]?.excerpt);
      return {
        ...cleaned,
        ...(e.title === undefined ? {} : { title: fitted(e.title, RELAY_DOCUMENT_TITLE_MAX, cleanText).text }),
        ...(e.content === undefined ? {} : { content: cleanContent(e.content) }),
      };
    }),
  };
}

/** 検証依頼の材料の掃除。どの欄も平文として、もう一度伏せ字を通し、URL を条件で替える。上限で切った項目の名前を onCut に渡す */
function cleanVerify(raw: VerifyMaterial, onCut: (name: string) => void): VerifyMaterial {
  const line = lineCleaner(onCut);
  const v = redact(raw) as VerifyMaterial;
  return {
    ...v,
    title: line("title", v.title),
    target: { ref: v.target.ref, title: line("target", v.target.title), version: line("target", v.target.version) },
    purpose: line("purpose", v.purpose),
    why_you: line("why_you", v.why_you),
    cost: line("cost", v.cost),
    preparation: line("preparation", v.preparation),
    steps: v.steps.map((s) => ({ open: line("steps", s.open), do: line("steps", s.do), expect: line("steps", s.expect) })),
    rollback: line("rollback", v.rollback),
  };
}

type DesignRow = NonNullable<ApprovalMaterial["designs"]>[number];

/** 設計書の章とモックの行の掃除。どの欄も平文として扱う */
function cleanDesign(row: DesignRow): DesignRow {
  const line = (text: string): string => fitted(text, 2_000, cleanText).text;
  const path = (text: string): string => fitted(text, 500, cleanText).text;
  const about = {
    issue: row.issue,
    pr: row.pr,
    title: row.title === null ? null : line(row.title),
    ...(row.approved === undefined ? {} : { approved: { pull: line(row.approved.pull), commit: fitted(row.approved.commit, 64, cleanText).text } }),
  };
  if (row.state === "none") return { state: row.state, ...about, detail: line(row.detail) };
  if (row.state === "unavailable") return { state: row.state, ...about, reason: line(row.reason) };
  return {
    state: row.state,
    ...about,
    chapters: row.chapters.map((c) => ({ path: path(c.path), chapter: line(c.chapter), change: line(c.change), url: line(c.url) })),
    mocks: row.mocks.map((m) => ({ path: path(m.path), screen: line(m.screen), url: line(m.url) })),
    changes: row.changes.map((c) => ({ path: path(c.path), removed: c.removed, diff: fitted(c.diff, DESIGN_DIFF_MAX, cleanText).text, url: line(c.url) })),
    ...(row.detail === undefined ? {} : { detail: line(row.detail) }),
  };
}

/** 伏せ字をもう一度通し、条件を外れた URL を替える。要約と指摘は Markdown、ほかは平文として扱う */
export function cleanMaterial(raw: ApprovalMaterial): ApprovalMaterial {
  const material = redact(raw) as ApprovalMaterial;
  const plain = (text: string, max: number): string => fitted(text, max, cleanText).text;
  const line = (text: string): string => plain(text, 2_000);
  const orNull = (text: string | null): string | null => (text === null ? null : line(text));
  const { design_review: review, merge, behavior_change, impact, criteria, ci, review: diffReview, unverified, rollback, change_size, user_impact, included_pulls, level_reason } = material;
  // 無い項目は無いまま残す（フロントは「この NDF は知らせない」と出す）。無し・取れなかったは、その文だけを掃除する
  const told = <K extends string, T extends { readonly state: "known" | "none" | "unavailable" }>(name: K, value: T | undefined, known: (value: Extract<T, { state: "known" }>) => Extract<T, { state: "known" }>): Partial<Record<K, T>> => {
    if (value === undefined) return {};
    const explained = value as { readonly detail?: string; readonly reason?: string };
    const cleaned = value.state === "known" ? known(value as Extract<T, { state: "known" }>) : { ...value, ...(explained.detail === undefined ? {} : { detail: line(explained.detail) }), ...(explained.reason === undefined ? {} : { reason: line(explained.reason) }) };
    return { [name]: cleaned } as Partial<Record<K, T>>;
  };
  const area = <A extends { readonly detail: string }>(value: A): A => ({ ...value, detail: line(value.detail) });
  const unverifiedItems = (items: readonly { what: string; impact: string }[]) => items.map((i) => ({ what: line(i.what), impact: line(i.impact) }));
  const finding = (f: Finding): Finding => ({ severity: plain(f.severity, 32), aspect: plain(f.aspect, 64), path: plain(f.path, 500), line: f.line, body: fitted(f.body, FINDING_MAX, cleanMarkdown).text });
  const summary = material.summary === null ? null : fitted(material.summary, MATERIAL_SUMMARY_MAX, cleanMarkdown);
  const truncated = new Set(material.truncated);
  const onCut = (name: string): void => void truncated.add(name);
  if (summary?.cut) onCut("summary");
  return {
    summary: summary?.text ?? null,
    design_review:
      review === null
        ? null
        : {
            ...review,
            skipped: orNull(review.skipped),
            findings: review.findings.map(finding),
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
    ...(material.version === undefined ? {} : { version: plain(material.version, 64) }),
    ...(material.on_github === undefined ? {} : { on_github: line(material.on_github) }),
    ...(material.recommendation === undefined ? {} : { recommendation: line(material.recommendation) }),
    ...(material.confirmations === undefined ? {} : { confirmations: line(material.confirmations) }),
    ...(material.unreleased === undefined ? {} : { unreleased: line(material.unreleased) }),
    ...(material.purpose === undefined ? {} : { purpose: line(material.purpose) }),
    ...(material.acceptance_criteria === undefined ? {} : { acceptance_criteria: material.acceptance_criteria.map(line) }),
    ...(material.unchanged === undefined ? {} : { unchanged: material.unchanged.map(line) }),
    ...(material.decisions === undefined ? {} : { decisions: material.decisions.map((d) => ({ decide: line(d.decide), recommendation: line(d.recommendation), reason: line(d.reason) })) }),
    ...(material.approved_criteria === undefined ? {} : { approved_criteria: material.approved_criteria.map(line) }),
    ...told("behavior_change", behavior_change, (v) => ({ ...v, before: line(v.before), after: line(v.after) })),
    ...told("impact", impact, (v) => ({ ...v, changed: v.changed.map(line), api: area(v.api), data: area(v.data), config: area(v.config) })),
    ...told("criteria", criteria, (v) => ({ ...v, items: v.items.map((i) => ({ ...i, criterion: line(i.criterion), test: line(i.test) })) })),
    ...told("ci", ci, (v) => ({ ...v, head: plain(v.head, 64), failed: v.failed.map(line), running: v.running.map(line) })),
    ...told("review", diffReview, (v) => ({ ...v, findings: v.findings.map((f) => ({ ...f, ...finding(f) })) })),
    // 取れなかったときも、NDF が見つけたものは残っている
    ...told("unverified", unverified?.state === "unavailable" ? { ...unverified, items: unverifiedItems(unverified.items) } : unverified, (v) => ({ ...v, items: unverifiedItems(v.items) })),
    ...told("rollback", rollback, (v) => ({ ...v, steps: plain(v.steps, FINDING_MAX) })),
    ...told("change_size", change_size, (v) => v),
    ...told("user_impact", user_impact, (v) => ({ ...v, features: v.features.map(line), fixes: v.fixes.map(line), compatibility: line(v.compatibility) })),
    ...told("included_pulls", included_pulls, (v) => ({ ...v, items: v.items.map((i) => ({ ...i, title: line(i.title) })) })),
    ...told("level_reason", level_reason, (v) => ({ ...v, text: line(v.text) })),
    ...(material.designs === undefined ? {} : { designs: material.designs.map(cleanDesign) }),
    ...(raw.ask === undefined ? {} : { ask: cleanAsk(raw.ask, onCut) }),
    ...(raw.verify === undefined ? {} : { verify: cleanVerify(raw.verify, onCut) }),
    unknown_fields: material.unknown_fields.map((name) => plain(name, 100)),
    // 上の項目を掃除し終えてから読む
    truncated: [...truncated],
    ...(material.omitted === undefined ? {} : { omitted: material.omitted }),
  };
}

/** 資料を gzip で縮め、1 行の上限に収まる切れ端にする。first は最初の切れ端の番号（取り次ぎの資料は RELAY_PART_FIRST から） */
export function materialParts(approvalId: string, material: ApprovalMaterial | RelayMaterial, first = 0): Omit<MaterialPartRow, "incarnation" | "schema_version">[] {
  const bytes = gzipSync(JSON.stringify(material));
  return Array.from({ length: Math.ceil(bytes.length / MATERIAL_PART_BYTES) }, (_, part) => ({
    approval_id: approvalId,
    part: first + part,
    body: new Uint8Array(bytes.subarray(part * MATERIAL_PART_BYTES, (part + 1) * MATERIAL_PART_BYTES)),
  }));
}

/** 切れ端のうち、承認資料のもの（relay が偽）か、取り次ぎの資料のもの（relay が真）をつないで読む */
async function readParts(db: Db, approvalId: string, relay: boolean): Promise<unknown> {
  const parts = (await loadAll<MaterialPartRow>(db, materialPartCodec, `APPROVAL#${approvalId}`, "MATERIAL#", "decisions")).filter((p) => p.row.part >= RELAY_PART_FIRST === relay);
  return JSON.parse(gunzipSync(Buffer.concat(parts.map((p) => p.row.body))).toString("utf8"));
}

export const readMaterial = async (db: Db, approvalId: string): Promise<ApprovalMaterial> => approvalMaterial.parse(await readParts(db, approvalId, false));

/** オーガナイザーが人へ出すときに付けた取り次ぎの資料（#1385） */
export const readRelay = async (db: Db, approvalId: string): Promise<RelayMaterial> => relayMaterial.parse(await readParts(db, approvalId, true));
