import { gunzipSync, gzipSync } from "node:zlib";
import { type ApprovalMaterial, approvalMaterial, type AskMaterial, clipAskExcerpt, DESIGN_DIFF_MAX, MATERIAL_PART_BYTES, MATERIAL_SUMMARY_MAX, materialPartCodec, type MaterialPartRow, PULL_TITLE_MAX, RELAY_DECIDE_MAX, RELAY_DOCUMENT_NOTE_MAX, RELAY_DOCUMENT_TITLE_MAX, RELAY_PART_FIRST, RELAY_PATH_MAX, RELAY_POINT_MAX, RELAY_SUMMARY_MAX, RELAY_TITLE_MAX, type RelayContent, type RelayEvidence, type RelayMaterial, relayMaterial, type RequestBrief, type VerifyMaterial } from "@nd-factory/contracts/rows/decisions";
import type { Db } from "@nd-factory/core/db";
import { redact } from "@nd-factory/core/redact";
import { loadAll } from "../projects/rows.ts";
import { cleanMarkdown, isWebUrl } from "./urls.ts";

// 承認資料の掃除と、表への置き方（docs/nd-factory/detail/decisions.md の「承認資料」）

const FINDING_MAX = 4_000;
type Finding = NonNullable<ApprovalMaterial["design_review"]>["findings"][number];

// 掃除は文を長くしうる（Markdown の逃がしの記号）。上限に収まるまで元の文を切って掃除し直す
export function fitted(text: string, max: number, clean: (text: string) => string = (whole) => whole): { readonly text: string; readonly cut: boolean } {
  let size = text.length;
  let out = clean(text);
  while (out.length > max) {
    size = Math.min(max, Math.floor(size * 0.9));
    out = clean(text.slice(0, size));
  }
  return { text: out, cut: size < text.length };
}

const plain = (text: string, max: number): string => fitted(text, max).text;
const line = (text: string): string => plain(text, 2_000);
const orNull = (text: string | null): string | null => (text === null ? null : line(text));

/** 根拠の掃除。抜粋はもう一度伏せ字を通して上限で切る。開くリンクは http と https だけを残す。before は伏せ字の前の根拠、onClip は抜粋を切ったときに呼ぶ */
function cleanEvidence<E extends AskMaterial["evidence"][number] | RelayEvidence>(e: E, before: string | undefined, onClip: () => void = () => {}): E {
  const { excerpt, clipped } = clipAskExcerpt(e.excerpt);
  if (clipped) onClip();
  return {
    ...e,
    ref: fitted(e.ref, 500).text,
    command: orNull(e.command),
    note: orNull(e.note),
    url: e.url !== null && isWebUrl(e.url) ? e.url : null,
    excerpt,
    clipped: e.clipped || clipped,
    redacted: e.redacted || e.excerpt !== before,
  };
}

/** 判断資料の掃除。抜粋はもう一度伏せ字を通して上限で切り、切ったら項目の名前を onCut に渡す（ほかの文は、受け取る形の上限が同じなので切れない）。開くリンクは http と https だけを残す */
function cleanAsk(raw: AskMaterial, onCut: (name: string) => void): AskMaterial {
  const ask = redact(raw) as AskMaterial;
  return {
    ...ask,
    source: fitted(ask.source, 100).text,
    question: line(ask.question),
    blocked: line(ask.blocked),
    findings: ask.findings.map(line),
    evidence: ask.evidence.map((e, i) => cleanEvidence(e, raw.evidence[i]?.excerpt, () => onCut("evidence"))),
    options: ask.options.map((o) => ({ ...o, changes: line(o.changes), compare: o.compare.map((c) => ({ name: fitted(c.name, 100).text, value: line(c.value) })), sample: o.sample === null ? null : fitted(o.sample, 4_000).text })),
    recommendation: { ...ask.recommendation, reason: line(ask.recommendation.reason) },
    changes_if: orNull(ask.changes_if),
    reversible: orNull(ask.reversible),
  };
}

/** 読む資料の中身の掃除（#1506）。題とパスを上限で切る（伏せ字は資料の全体に通してある） */
function cleanContent(content: RelayContent): RelayContent {
  if (content.kind === "file" || content.kind === "unavailable") return content;
  const title = fitted(content.title, PULL_TITLE_MAX).text;
  if (content.kind === "issue") return { ...content, title };
  const files = content.changes.files.map((file) => ({ ...file, path: fitted(file.path, RELAY_PATH_MAX).text }));
  return { ...content, title, changes: { ...content.changes, files } };
}

/** 省ける項目 1 つ。無い項目は無いまま残す（フロントは「この NDF は知らせない」と出す） */
const given = <K extends string, T>(name: K, value: T | undefined, clean: (value: T) => T): Partial<Record<K, T>> => (value === undefined ? {} : ({ [name]: clean(value) } as Partial<Record<K, T>>));

/** 依頼の前置きと取り次ぎの資料が共に持つ項目の掃除。どの文も平文として扱い、開く所は http と https だけを残す。伏せ字は資料の全体に通してある */
const cleanHead = ({ premise, problem, to_decide, headline, target }: Pick<RequestBrief, "premise" | "problem" | "to_decide" | "headline" | "target">): Pick<RequestBrief, "premise" | "problem" | "to_decide" | "headline" | "target"> => ({
  ...given("premise", premise, line),
  ...given("problem", problem, line),
  ...given("to_decide", to_decide, line),
  ...given("headline", headline, line),
  ...given("target", target, ({ title, version, url }) => ({ title: line(title), ...given("version", version, line), ...(url !== undefined && isWebUrl(url) ? { url } : {}) })),
});

/** 依頼の前置きの掃除 */
const cleanBrief = (brief: RequestBrief): RequestBrief => ({
  ...brief,
  ...cleanHead(brief),
  ...given("background", brief.background, line),
  ...given("happens_next", brief.happens_next, line),
  ...given("revisions", brief.revisions, (revisions) => revisions.map((r) => ({ ...r, reason: line(r.reason), fields: r.fields.map((name) => plain(name, 100)) }))),
});

/** 取り次ぎの資料の掃除（#1385）。文と選択肢は伏せ字を通し、上限で切る。根拠は判断資料と同じく掃除する */
export function cleanRelay(raw: RelayMaterial): RelayMaterial {
  const label = (text: string): string => fitted(text, 200).text;
  const relay = redact(raw) as RelayMaterial;
  const { decide, points, summary, no_mock } = relay;
  return {
    ...relay,
    ...cleanHead(relay),
    title: fitted(relay.title, RELAY_TITLE_MAX).text,
    ...(decide === undefined ? {} : { decide: fitted(decide, RELAY_DECIDE_MAX).text }),
    ...(points === undefined ? {} : { points: points.map((point) => fitted(point, RELAY_POINT_MAX).text) }),
    ...(summary === undefined ? {} : { summary: fitted(summary, RELAY_SUMMARY_MAX).text }),
    ...(no_mock === undefined ? {} : { no_mock: fitted(no_mock, RELAY_DOCUMENT_NOTE_MAX).text }),
    options: relay.options.map((o) => ({ ...o, label: label(o.label), description: line(o.description) })),
    recommendation: { option: label(relay.recommendation.option), reason: line(relay.recommendation.reason) },
    evidence: relay.evidence.map((e, i) => {
      const cleaned = cleanEvidence(e, raw.evidence[i]?.excerpt);
      return {
        ...cleaned,
        ...(e.title === undefined ? {} : { title: fitted(e.title, RELAY_DOCUMENT_TITLE_MAX).text }),
        ...(e.content === undefined ? {} : { content: cleanContent(e.content) }),
      };
    }),
  };
}

/** 検証依頼の材料の掃除。どの欄も平文として、もう一度伏せ字を通し、上限で切る */
function cleanVerify(raw: VerifyMaterial): VerifyMaterial {
  const v = redact(raw) as VerifyMaterial;
  return {
    ...v,
    title: line(v.title),
    target: { ref: v.target.ref, title: line(v.target.title), version: line(v.target.version) },
    purpose: line(v.purpose),
    why_you: line(v.why_you),
    cost: line(v.cost),
    preparation: line(v.preparation),
    steps: v.steps.map((s) => ({ open: line(s.open), do: line(s.do), expect: line(s.expect) })),
    rollback: line(v.rollback),
  };
}

type DesignRow = NonNullable<ApprovalMaterial["designs"]>[number];

/** 設計書の章とモックの行の掃除。どの欄も平文として扱う */
function cleanDesign(row: DesignRow): DesignRow {
  const path = (text: string): string => fitted(text, 500).text;
  const about = {
    issue: row.issue,
    pr: row.pr,
    title: row.title === null ? null : line(row.title),
    ...(row.approved === undefined ? {} : { approved: { pull: line(row.approved.pull), commit: fitted(row.approved.commit, 64).text } }),
  };
  if (row.state === "none") return { state: row.state, ...about, detail: line(row.detail) };
  if (row.state === "unavailable") return { state: row.state, ...about, reason: line(row.reason) };
  return {
    state: row.state,
    ...about,
    chapters: row.chapters.map((c) => ({ path: path(c.path), chapter: line(c.chapter), change: line(c.change), url: line(c.url) })),
    mocks: row.mocks.map((m) => ({ path: path(m.path), screen: line(m.screen), url: line(m.url) })),
    changes: row.changes.map((c) => ({ path: path(c.path), removed: c.removed, diff: fitted(c.diff, DESIGN_DIFF_MAX).text, url: line(c.url) })),
    ...(row.detail === undefined ? {} : { detail: line(row.detail) }),
  };
}

type Told = { readonly state: "known" | "none" | "unavailable" };
type Known<T> = Extract<T, { state: "known" }>;

/** 確認結果の項目 1 つ。無し・取れなかったは、その文だけを掃除する */
const told = <K extends string, T extends Told>(name: K, value: T | undefined, known: (value: Known<T>) => Known<T>): Partial<Record<K, T>> =>
  given(name, value, (v) => {
    if (v.state === "known") return known(v as Known<T>);
    const { detail, reason } = v as { readonly detail?: string; readonly reason?: string };
    return { ...v, ...given("detail", detail, line), ...given("reason", reason, line) };
  });

const cleanFinding = (f: Finding): Finding => ({ severity: plain(f.severity, 32), aspect: plain(f.aspect, 64), path: plain(f.path, 500), line: f.line, body: fitted(f.body, FINDING_MAX, cleanMarkdown).text });

const cleanDesignReview = (review: NonNullable<ApprovalMaterial["design_review"]>): ApprovalMaterial["design_review"] => ({ ...review, skipped: orNull(review.skipped), findings: review.findings.map(cleanFinding) });

const cleanMerge = (merge: NonNullable<ApprovalMaterial["merge"]>): ApprovalMaterial["merge"] => ({
  pulls: merge.pulls.map(line),
  head: merge.head === null ? null : plain(merge.head, 64),
  into: orNull(merge.into),
  deploys_checked: merge.deploys_checked.map(line),
  risks: merge.risks.map(line),
  reask: orNull(merge.reask),
});

/** 伏せ字をもう一度通し、上限で切る。URL は替えない。要約と指摘は Markdown、ほかは平文として扱う */
export function cleanMaterial(raw: ApprovalMaterial): ApprovalMaterial {
  const material = redact(raw) as ApprovalMaterial;
  const { design_review, merge, unverified } = material;
  const lines = (texts: string[]): string[] => texts.map(line);
  const area = <A extends { readonly detail: string }>(value: A): A => ({ ...value, detail: line(value.detail) });
  const unverifiedItems = (items: readonly { what: string; impact: string }[]) => items.map((i) => ({ what: line(i.what), impact: line(i.impact) }));
  const summary = material.summary === null ? null : fitted(material.summary, MATERIAL_SUMMARY_MAX, cleanMarkdown);
  const truncated = new Set(material.truncated);
  const onCut = (name: string): void => void truncated.add(name);
  if (summary?.cut) onCut("summary");
  return {
    summary: summary?.text ?? null,
    design_review: design_review === null ? null : cleanDesignReview(design_review),
    diff: material.diff,
    merge: merge === null ? null : cleanMerge(merge),
    ...given("version", material.version, (version) => plain(version, 64)),
    ...given("on_github", material.on_github, line),
    ...given("recommendation", material.recommendation, line),
    ...given("confirmations", material.confirmations, line),
    ...given("unreleased", material.unreleased, line),
    ...given("purpose", material.purpose, line),
    ...given("acceptance_criteria", material.acceptance_criteria, lines),
    ...given("unchanged", material.unchanged, lines),
    ...given("decisions", material.decisions, (decisions) => decisions.map((d) => ({ decide: line(d.decide), recommendation: line(d.recommendation), reason: line(d.reason) }))),
    ...given("approved_criteria", material.approved_criteria, lines),
    ...given("brief", material.brief, cleanBrief),
    ...told("behavior_change", material.behavior_change, (v) => ({ ...v, before: line(v.before), after: line(v.after) })),
    ...told("impact", material.impact, (v) => ({ ...v, changed: lines(v.changed), api: area(v.api), data: area(v.data), config: area(v.config) })),
    ...told("criteria", material.criteria, (v) => ({ ...v, items: v.items.map((i) => ({ ...i, criterion: line(i.criterion), test: line(i.test) })) })),
    ...told("ci", material.ci, (v) => ({ ...v, head: plain(v.head, 64), failed: lines(v.failed), running: lines(v.running) })),
    ...told("review", material.review, (v) => ({ ...v, findings: v.findings.map((f) => ({ ...f, ...cleanFinding(f) })) })),
    // 取れなかったときも、NDF が見つけたものは残っている
    ...told("unverified", unverified?.state === "unavailable" ? { ...unverified, items: unverifiedItems(unverified.items) } : unverified, (v) => ({ ...v, items: unverifiedItems(v.items) })),
    ...told("rollback", material.rollback, (v) => ({ ...v, steps: plain(v.steps, FINDING_MAX) })),
    ...told("change_size", material.change_size, (v) => v),
    ...told("user_impact", material.user_impact, (v) => ({ ...v, features: lines(v.features), fixes: lines(v.fixes), compatibility: line(v.compatibility) })),
    ...told("included_pulls", material.included_pulls, (v) => ({ ...v, items: v.items.map((i) => ({ ...i, title: line(i.title) })) })),
    ...told("level_reason", material.level_reason, (v) => ({ ...v, text: line(v.text) })),
    ...given("designs", material.designs, (designs) => designs.map(cleanDesign)),
    ...given("ask", raw.ask, (ask) => cleanAsk(ask, onCut)),
    ...given("verify", raw.verify, cleanVerify),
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
