import { createHash } from "node:crypto";
import type { ApprovalRequest } from "@nd-factory/contracts/machine-endpoint";
import type { designFinding } from "@nd-factory/contracts/rows/decisions";
import { type ApprovalMaterial, approvalMaterial, ASK_URL_MAX, BRIEF_TEXTS, DESIGN_DIFF_MAX, DESIGN_FILES_MAX, MATERIAL_DIFF_MAX, MATERIAL_ITEMS_MAX, MATERIAL_PULLS_MAX, MATERIAL_SUMMARY_MAX, type RequestBrief, requestBrief } from "@nd-factory/contracts/rows/decisions";
import { redact } from "@nd-factory/core/redact";
import { z } from "zod";

// 承認を待つ課題の `approval`（`ndf run --status`）から、要約値と、サーバーへ送る承認資料を作る
// （docs/nd-factory/detail/decisions.md の「承認資料」）

/** 承認資料 1 件。`digest` は切る前・伏せ字の前の値から計算する。リリースの確認は `issue` が null */
export type Approval = Pick<ApprovalRequest, "issue" | "step" | "what" | "digest" | "material">;

const WHAT_MAX = 200;
const LINE_MAX = 2_000;
const FINDING_MAX = 4_000;
const FINDINGS_MAX = 50;

/** 鍵の順によらず同じになる JSON */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}

/** 要約値。`approval` の全体が入るので、知らない項目が変わっても変わる。費用は `approval` の外にある。CI の結果は読んでいる間に変わるので外す。通知の題にだけ使う 1 文の要約（`headline`）も外し、要約だけが違う依頼を別の依頼と数えない */
function digestOf(issue: number | null, step: string, given: object): string {
  const { headline: _headline, ...raw } = given as { headline?: unknown; verification?: unknown };
  const { verification } = raw;
  const { ci: _ci, ...checked } = z.looseObject({}).safeParse(verification).data ?? {};
  const approval = verification === undefined ? raw : { ...raw, verification: checked };
  return createHash("sha256").update(canonical({ issue, step, approval })).digest("hex");
}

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

/** NDF の推奨（`recommend`）。`fixes` は、直してから承認するときの直す中身 */
const recommendSchema = z.looseObject({ choice: z.enum(["approve", "fix"]), reason: text.min(1), fixes: lines.nullish() });
const RECOMMEND_CHOICES = { approve: "承認してよい", fix: "直してから承認する" } as const;

/** NDF の推奨を、フロントの「推奨」に出す 1 つの文にする */
function recommendText({ choice, reason, fixes }: z.infer<typeof recommendSchema>): string {
  const detail = fixes == null || fixes.length === 0 ? "" : `（${fixes.join(" / ")}）`;
  return `${RECOMMEND_CHOICES[choice]}。${reason}${detail}`;
}

/** 要求の承認の「決めること」と、推す案と理由 */
const decisionsSchema = z.array(z.looseObject({ decide: text, recommendation: text, reason: text }));

type Cap = (max: number) => (value: string) => string;

/** 状態（known・none・unavailable）を持つ項目の形。`cap` は上限で切って切ったことを残し、`over` は並びを切ったことを残す。形の違う項目は読まない */
function toldShapes(cap: Cap, over: () => void) {
  const line = text.transform(cap(LINE_MAX));
  const long = text.transform(cap(FINDING_MAX));
  const name = (max: number) => text.transform((value) => cut(value, max));
  const count = z.int().min(0);
  const many = <T extends z.ZodType>(item: T, max = MATERIAL_ITEMS_MAX) =>
    z.array(item).transform((values) => {
      if (values.length > max) over();
      return values.slice(0, max);
    });
  const none = z.object({ state: z.literal("none"), detail: line });
  const unavailable = z.object({ state: z.literal("unavailable"), reason: line });
  const told = <S extends z.ZodRawShape>(shape: S) => z.discriminatedUnion("state", [z.object({ state: z.literal("known"), ...shape }), none, unavailable]);
  const area = z.object({ result: z.enum(["changed", "unchanged", "unchecked"]), detail: line });
  const unverified = many(z.object({ what: line, impact: line }));
  return {
    behavior_change: told({ before: line, after: line }),
    impact: told({ changed: many(line), api: area, data: area, config: area }),
    criteria: told({ items: many(z.object({ criterion: line, met: z.boolean(), test: line })) }),
    ci: told({ result: z.enum(["passed", "failed", "running"]), head: name(64), passed: count, failed: many(line), running: many(line) }),
    review: told({
      rounds: count,
      fixes: count,
      findings: many(z.object({ severity: name(32), aspect: name(64), path: name(500), line: count.nullish().transform((value) => value ?? null), body: long, round: count, handed_to_fix: z.boolean() })),
    }),
    unverified: z.discriminatedUnion("state", [z.object({ state: z.literal("known"), items: unverified }), none, unavailable.extend({ items: z.union([unverified, z.undefined().transform(() => [])]) })]),
    rollback: told({ steps: long, minutes: count, data_change: z.boolean() }),
    change_size: told({ files: count, additions: count, deletions: count }),
    user_impact: told({ features: many(line), fixes: many(line), compatibility: line }),
    included_pulls: told({ items: many(z.object({ number: z.int().min(1), title: line }), MATERIAL_PULLS_MAX) }),
    level_reason: told({ text: line }),
  };
}

/** 設計書の章とモックの行（`designs`）の形。設計の承認を済ませた Issue は `approved` と `changes`、ほかは `chapters` と `mocks` を持つ */
function designShape(cap: Cap, over: () => void) {
  const line = text.transform(cap(LINE_MAX));
  const url = text.min(1).max(LINE_MAX);
  const path = text.min(1).max(500);
  const files = <T extends z.ZodType>(item: T) =>
    z.array(item).transform((values) => {
      if (values.length > DESIGN_FILES_MAX) over();
      return values.slice(0, DESIGN_FILES_MAX);
    });
  const about = { issue: z.int().min(1).nullable(), pr: z.int().min(1), title: line.nullable(), approved: z.object({ pull: url, commit: text.min(1).max(64) }).optional() };
  const chapters = files(z.object({ path, chapter: line, change: line, url }));
  const mocks = files(z.object({ path, screen: line, url }));
  const changes = files(z.object({ path, removed: z.boolean(), diff: text.transform(cap(DESIGN_DIFF_MAX)), url }));
  const known = { state: z.literal("known"), ...about, detail: line.optional() };
  const row = z.union([
    z.object({ ...known, approved: about.approved.unwrap(), changes }).transform((value) => ({ ...value, chapters: [], mocks: [] })),
    z.object({ ...known, chapters, mocks }).transform((value) => ({ ...value, changes: [] })),
    z.object({ state: z.literal("none"), ...about, detail: line }),
    z.object({ state: z.literal("unavailable"), ...about, reason: line }),
  ]);
  return z.array(row).transform((rows) => {
    if (rows.length > MATERIAL_PULLS_MAX) over();
    return rows.slice(0, MATERIAL_PULLS_MAX);
  });
}
type ToldName = keyof ReturnType<typeof toldShapes>;
const TOLD_NAMES = ["behavior_change", "impact", "unverified", "rollback", "change_size", "user_impact", "included_pulls", "level_reason"] as const satisfies readonly ToldName[];
const VERIFICATION_NAMES = ["criteria", "ci", "review"] as const satisfies readonly ToldName[];

// 依頼の前置き（docs/nd-factory/detail/decisions.md の「依頼の前置き」、#3485）。どの項目も、無いか読めない形なら、その項目だけを省く
const briefText = z.string().regex(/\S/).nullish().catch(null);
const briefFields = z.looseObject({
  asks_for: requestBrief.shape.asks_for.nullish().catch(null),
  target: z.looseObject({ title: text.regex(/\S/), version: briefText, place: briefText, url: briefText }).nullish().catch(null),
  premise: briefText,
  problem: briefText,
  to_decide: briefText,
  background: briefText,
  happens_next: briefText,
  headline: briefText,
  short_id: requestBrief.shape.short_id.nullish().catch(null),
});

/** NDF が依頼に足した項目（伏せ字を通したもの）から作る前置き。文の項目も短い ID も要約も無ければ、項目を持たない前の版の依頼なので null */
export function briefOf(given: Partial<Record<keyof z.infer<typeof briefFields>, unknown>>): RequestBrief | null {
  const { asks_for, target, short_id, headline, ...read } = briefFields.parse(given);
  const truncated = new Set<string>();
  const clip = (name: string, value: string): string => {
    const out = cut(value, LINE_MAX);
    if (out.length < value.length) truncated.add(name);
    return out;
  };
  const texts = BRIEF_TEXTS.flatMap((name) => (read[name] == null ? [] : [[name, clip(name, read[name])] as const]));
  if (texts.length === 0 && short_id == null && headline == null) return null;
  // 手元のファイルなど、開く URL の無い対象もある。長すぎる URL は、途中で切ると別の所を指すので載せない
  const url = [target?.url, target?.place].find((place) => /^https?:\/\//i.test(place ?? ""));
  if (url != null && url.length > ASK_URL_MAX) truncated.add("target");
  return {
    ...(asks_for == null ? {} : { asks_for }),
    ...(target == null
      ? {}
      : { target: { title: clip("target", target.title), ...(target.version == null ? {} : { version: clip("target", target.version) }), ...(url == null || url.length > ASK_URL_MAX ? {} : { url }) } }),
    ...Object.fromEntries(texts),
    // フロントに出さない項目なので、切っても truncated に入れない
    ...(headline == null ? {} : { headline: cut(headline, LINE_MAX) }),
    ...(short_id == null ? {} : { short_id }),
    ...(truncated.size === 0 ? {} : { truncated: [...truncated] }),
  };
}

/** `ndf run` と計画が組む承認の行の前置き（NDF の approval-material.schema.json の brief）。見せる順の見出しと文の並びで、前の形は key を持たない */
const briefRows = z.array(z.looseObject({ key: z.string().nullish(), name: text, text }));
/** key を持たない前の形の、見出しから key への対応 */
const ROW_KEYS: ReadonlyMap<string, string> = new Map([
  ["頼んでいること", "asks_for"],
  ["対象", "target"],
  ["背景", "background"],
  ["すぐ起きること", "effects"],
]);
/** 「頼んでいること」の文から値への対応 */
const ASKS_FOR: ReadonlyMap<string, RequestBrief["asks_for"]> = new Map([
  ["承認", "approval"],
  ["選択", "choice"],
  ["作業", "work"],
]);
/** 「対象」の文（`<題>（バージョン <版>） <開く所>`） */
const ROW_TARGET = /^(.+)（バージョン ([^（）]+)） (\S+)$/s;

/** 承認の行の並びから作る前置き。推す回答（advice）と分かったこと（facts）は、同じ中身を承認資料のほかの項目が持つので読まない */
function briefOfRows(rows: z.infer<typeof briefRows>): RequestBrief | null {
  const by = new Map(rows.map((row) => [row.key ?? ROW_KEYS.get(row.name) ?? row.name, inScreenWords(row.text)]));
  const target = by.get("target");
  const [, title = target, version, place] = ROW_TARGET.exec(target ?? "") ?? [];
  return briefOf({ ...Object.fromEntries(by), asks_for: ASKS_FOR.get(by.get("asks_for") ?? ""), target: { title, version, place }, happens_next: by.get("effects") });
}

/** 待っている承認の資料。`approval` が読めない形なら null */
export function approvalOf(issue: number | null, step: string, raw: unknown): Approval | null {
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
  // どの承認でも、項目が無いことは「この NDF は知らせない」と出すので、無いまま送る
  const told: Partial<Record<ToldName, unknown>> = {};
  const broken: string[] = [];
  const tell = (source: object, name: ToldName, label: string): void => {
    const value = (source as Record<string, unknown>)[name];
    if (value === undefined) return;
    const parsed = toldShapes((max) => capped(label, max), () => truncated.add(label))[name].safeParse(value);
    if (parsed.success) told[name] = parsed.data;
    else broken.push(label);
    known.add(label);
  };
  for (const name of TOLD_NAMES) tell(fields, name, name);
  const verification = z.looseObject({}).safeParse(fields["verification"]).data;
  if (verification !== undefined) {
    known.add("verification");
    for (const name of VERIFICATION_NAMES) tell(verification, name, `verification.${name}`);
    broken.push(...Object.keys(verification).filter((name) => !(VERIFICATION_NAMES as readonly string[]).includes(name)).map((name) => `verification.${name}`));
  }
  const designs = read("designs", designShape((max) => capped("designs", max), () => truncated.add("designs")), (value) => value);
  const pulls = list("pulls", 100);
  const head = read("head", text.max(64), (value) => value);
  const into = read("into", text, capped("into", LINE_MAX));
  const deploys = list("deploys_checked", 100);
  const risks = list("risks", 200);
  const reask = read("reask", text, capped("reask", LINE_MAX));
  const version = read("version", text.max(64), (value) => value);
  const on_github = read("on_github", z.looseObject({ how: text }), ({ how }) => capped("on_github", LINE_MAX)(how));
  // 推奨（承認してよいか、直すか、直すならどう直すか）。NDF は選択と理由に分けた `recommend` で知らせる。文の `recommendation` があればそのまま送る
  const recommendation =
    read("recommendation", text.min(1), capped("recommendation", LINE_MAX)) ?? read("recommend", recommendSchema, (value) => capped("recommendation", LINE_MAX)(recommendText(value)));
  // 版上げの PR が出すバージョンの残りの確認（まとめの Issue の URL と残りの件数）。NDF の文のまま送る
  const confirmations = read("confirmations", text.min(1), capped("confirmations", LINE_MAX));
  // PR を作らないリリースの、まだ出さない変更。NDF の文のまま送る
  const unreleased = read("unreleased", text.min(1), capped("unreleased", LINE_MAX));
  // 要求の承認の資料
  const requirement = {
    purpose: read("purpose", text.min(1), capped("purpose", LINE_MAX)),
    acceptance_criteria: list("acceptance_criteria", MATERIAL_ITEMS_MAX),
    unchanged: list("unchanged", MATERIAL_ITEMS_MAX),
    decisions: read("decisions", decisionsSchema, (values) => {
      if (values.length > MATERIAL_ITEMS_MAX) truncated.add("decisions");
      const clip = capped("decisions", LINE_MAX);
      return values.slice(0, MATERIAL_ITEMS_MAX).map((d) => ({ decide: clip(d.decide), recommendation: clip(d.recommendation), reason: clip(d.reason) }));
    }),
    approved_criteria: list("approved_criteria", MATERIAL_ITEMS_MAX),
  };
  // NDF は 1 文の要約を、見出しの並び（brief）の外に持つ
  const headline = read("headline", text, (value) => briefOf({ headline: inScreenWords(value) }));
  const rows = read("brief", briefRows, briefOfRows);
  const brief = rows === null && headline === null ? null : { ...rows, ...headline };
  const isMerge = [pulls, head, into, deploys, risks, reask].some((value) => value !== null);

  const material = approvalMaterial.safeParse({
    summary,
    design_review,
    diff,
    merge: isMerge ? { pulls: pulls ?? [], head, into, deploys_checked: deploys ?? [], risks: risks ?? [], reask } : null,
    ...(version === null ? {} : { version }),
    ...(on_github === null ? {} : { on_github }),
    ...(recommendation === null ? {} : { recommendation }),
    ...(confirmations === null ? {} : { confirmations }),
    ...(unreleased === null ? {} : { unreleased }),
    ...Object.fromEntries(Object.entries(requirement).filter(([, value]) => value !== null)),
    ...(brief === null ? {} : { brief }),
    ...told,
    ...(designs === null ? {} : { designs }),
    // 形の違う項目も、知らない項目と同じく名前だけを出す
    unknown_fields: [...Object.keys(fields).filter((name) => name !== "" && !known.has(name) && fields[name] !== null), ...broken].slice(0, 50).map((name) => cut(name, 100)),
    truncated: [...truncated].slice(0, 50),
  });
  return material.success ? { issue, step, what: cut(what, WHAT_MAX), digest: digestOf(issue, step, raw as object), material: material.data } : null;
}

/** リリースの確認（バージョンを出すか）と、PR を作らないリリースの承認の工程の名前（区分 release） */
const RELEASE_STEP = "release";
/** リリースの PR のマージの承認の工程の名前（区分 release_pull） */
const RELEASE_PULL_STEP = "release_pull";
/** スーパーバイザーが待つ Issue の承認の工程の名前（区分 merge）。NDF はこの承認を「本番へのマージを承認するか」と問う */
const MERGE_STEP = "approve_merge";
/** スーパーバイザーが Issue について人に問う質問の工程の名前（区分 other） */
const QUESTION_STEP = "supervisor_ask";
/** GitHub の上の承認かマージを待つ材料の印。済めば回答なしで進むので、回答を求めない */
const ON_GITHUB = "on_github";

/** スーパーバイザーの項目が、GitHub の上の承認かマージを待つものか */
export const isOnGithub = (item: unknown): boolean => z.looseObject({ approval: z.looseObject({ [ON_GITHUB]: z.unknown() }) }).safeParse(item).data?.approval[ON_GITHUB] !== undefined;

/** スーパーバイザーへ `ndf supervisor --ask` で渡す回答の文。決まった形の答えを持たない前の版の NDF と、その形で答えられないものに使う。却下の文の後には理由を続ける */
type SupervisorReply = { approved: string; rejected: string };
/**
 * スーパーバイザーが人の承認か回答を待つもの 1 件の資料と、回答の渡し方。`target` は決まった形の答え（`ndf supervisor --approve`・`--reject`）の対象で、
 * 承認を待つ Issue の番号か、版上げの PR か PR を作らないリリース（`release`）。その形で答えられないもの（リリースの確認・Issue の質問）は null
 */
export type SupervisorApproval = Approval & { pr: number | null; reply: SupervisorReply; target: number | "release" | null };

/** NDF の文の語を、フロントの語にそろえる。NDF の「版上げ」は、フロントでは「リリース」と呼ぶ */
export const inScreenWords = (value: string): string => value.replaceAll("版上げ", "リリース");

const releaseSchema = z.looseObject({ name: text.min(1), reason: text.min(1), pulls: z.array(z.unknown()).nullish(), version: z.string().nullish() });

/** 問いの文の「バージョン 12.5.0 を出すか」の、出すバージョン。前のバージョン（`ndf--v12.4.49 から`）は「を出」が続かないので取らない */
const ASKED_VERSION = /(?<![\d.])(\d+\.\d+\.\d+)(?!\.?\d)\s*を出/;

/**
 * リリースの確認への回答の文。NDF は問いのバージョンを挙げない回答を受け取らないので、項目 `version` か問いの文から読んだバージョンを挙げる。
 * どちらからも読めなければ、バージョンを持たない前の版の NDF の形で答える
 */
function releaseReply(level: string, reason: string, version: string | null | undefined): SupervisorReply {
  const asked = version?.trim() || ASKED_VERSION.exec(reason)?.[1];
  return asked === undefined
    ? { approved: `${level.toUpperCase()} で出す`, rejected: "まだ出さない。理由: " }
    : versionReply(asked);
}

/** バージョンを挙げて答える文 */
const versionReply = (version: string): SupervisorReply => ({ approved: `${version} で出す`, rejected: `${version} はまだ出さない。理由: ` });

/** バージョンを出すかを人に聞いている項目（`ndf supervisor --status`）の資料。読めない形なら null */
function releaseOf(item: unknown): SupervisorApproval | null {
  const read = releaseSchema.safeParse(item).data;
  if (read === undefined) return null;
  const { name, reason, pulls, version, user_impact, level_reason, rollback, designs } = read;
  // 材料を持たない前の版でも、含む PR の番号と題は出している
  const included_pulls = read["included_pulls"] ?? (pulls == null || pulls.length === 0 ? undefined : { state: "known", items: pulls });
  const told = Object.fromEntries(Object.entries({ user_impact, level_reason, included_pulls, rollback, designs }).filter(([, value]) => value !== undefined));
  // 前置きはほかの項目から組んだ文で、1 文の要約は通知の題にだけ使うので、要約値には入れない
  const approval = approvalOf(null, RELEASE_STEP, { what: inScreenWords(reason), ...told, ...Object.fromEntries(["brief", "headline"].flatMap((name) => (read[name] == null ? [] : [[name, read[name]]]))) });
  if (approval === null) return null;
  return { ...approval, pr: null, digest: digestOf(null, RELEASE_STEP, { what: reason, level: name, ...told }), reply: releaseReply(name, reason, version), target: null };
}

const askingSchema = z.looseObject({ kind: z.enum(["release", "issue"]), name: text.min(1), reason: z.string().nullish(), approval: z.unknown().optional() });
const heldSchema = z.looseObject({ what: text.min(1) });
/** PR を作らないリリース。出すコミットを `head`（SHA）と `commit`（URL）に持つ */
const commitSchema = z.looseObject({ pr: z.literal(""), version: text.min(1), head: text.min(7), commit: text.min(1) });
const pullSchema = z.looseObject({ pr: text, version: z.string().nullish() });

/**
 * スーパーバイザーが人の承認か回答を待つ項目（`ndf supervisor --status` の `asking`）の資料。読めない形と、GitHub の上で待つものは null。
 * 回答は、NDF の質問の文が挙げる例の形で渡す
 */
export function supervisorApprovalOf(item: unknown): SupervisorApproval | null {
  const read = askingSchema.safeParse(item).data;
  if (read === undefined) return null;
  // `approval` が null のリリースは、資料を読めなかったリリースの PR の承認で、リリースの確認ではない
  if (read.kind === "release" && read.approval === undefined) return releaseOf(item);
  if (read.kind === "issue" && read.approval == null) return issueQuestionOf(read.name, read.reason ?? null);
  const held = heldSchema.safeParse(read.approval).data;
  if (held === undefined || ON_GITHUB in held) return null;
  const screened = { ...held, what: inScreenWords(held.what) };
  return read.kind === "release" ? (releaseCommitOf(screened) ?? releasePullOf(screened)) : issueApprovalOf(read.name, screened);
}

/** `#12` の形の Issue の番号。違う形なら null */
const issueNumberOf = (name: string): number | null => (/^#\d+$/.test(name) ? Number(name.slice(1)) : null);

/** PR を作らずに、選んだコミットをそのまま本番へ出すかの承認。PR をマージしないので、リリースの確認と同じ区分にする */
function releaseCommitOf(held: z.infer<typeof heldSchema>): SupervisorApproval | null {
  const release = commitSchema.safeParse(held).data;
  if (release === undefined) return null;
  const { version, head } = release;
  // `commit` と `links` は `head` から作れる URL なので、資料に重ねて持たない
  const { commit: _commit, links: _links, ...rest } = held;
  const approval = approvalOf(null, RELEASE_STEP, { ...rest, what: `バージョン ${version}（コミット ${head.slice(0, 7)}）を本番へ出すか` });
  return approval === null ? null : { ...approval, pr: null, reply: versionReply(version), target: "release" };
}

/** リリースの PR を本番へマージするかの承認。回答は PR の番号を挙げる。本番のブランチを戻す PR はバージョンを持たないので、NDF の文を題にする */
function releasePullOf(held: z.infer<typeof heldSchema>): SupervisorApproval | null {
  const pull = pullSchema.safeParse(held).data;
  const number = /\/pull\/([1-9]\d*)$/.exec(pull?.pr ?? "")?.[1];
  if (pull === undefined || number === undefined) return null;
  const what = pull.version == null ? held.what : `リリースの PR #${number}（バージョン ${pull.version}）を本番へマージするか`;
  const approval = approvalOf(null, RELEASE_PULL_STEP, { ...held, what });
  return approval === null ? null : { ...approval, pr: Number(number), reply: { approved: `#${number} を承認する`, rejected: `#${number} はまだ出さない。理由: ` }, target: "release" };
}

/** `ndf run` が承認で止まった Issue を、スーパーバイザーが材料を添えて問うもの */
function issueApprovalOf(name: string, held: z.infer<typeof heldSchema>): SupervisorApproval | null {
  const issue = issueNumberOf(name);
  const approval = issue === null ? null : approvalOf(issue, MERGE_STEP, held);
  return approval === null ? null : { ...approval, pr: null, reply: issueReply(name), target: issue };
}

/** スーパーバイザーが Issue について問う質問（閉じてよいかなど）。題に収まらない質問の全文は、概要に出す */
function issueQuestionOf(name: string, question: string | null): SupervisorApproval | null {
  const issue = issueNumberOf(name);
  if (issue === null || question === null || question.trim() === "") return null;
  const said = inScreenWords(question);
  const approval = approvalOf(issue, QUESTION_STEP, { what: said, summary: said });
  return approval === null ? null : { ...approval, pr: null, reply: issueReply(name), target: null };
}

const issueReply = (name: string): SupervisorReply => ({ approved: `${name} を承認する`, rejected: `${name} を却下する。理由: ` });
