import { createHash } from "node:crypto";
import type { ApprovalRequest } from "@nd-factory/contracts/machine-endpoint";
import type { designFinding } from "@nd-factory/contracts/rows/decisions";
import { type ApprovalMaterial, approvalMaterial, MATERIAL_DIFF_MAX, MATERIAL_ITEMS_MAX, MATERIAL_PULLS_MAX, MATERIAL_SUMMARY_MAX } from "@nd-factory/contracts/rows/decisions";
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

/** 要約値。`approval` の全体が入るので、知らない項目が変わっても変わる。費用は `approval` の外にある。CI の結果は読んでいる間に変わるので外す */
function digestOf(issue: number | null, step: string, raw: object): string {
  const { verification } = raw as { verification?: unknown };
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
type ToldName = keyof ReturnType<typeof toldShapes>;
const TOLD_NAMES = ["behavior_change", "impact", "unverified", "rollback", "change_size", "user_impact", "included_pulls", "level_reason"] as const satisfies readonly ToldName[];
const VERIFICATION_NAMES = ["criteria", "ci", "review"] as const satisfies readonly ToldName[];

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
  const pulls = list("pulls", 100);
  const head = read("head", text.max(64), (value) => value);
  const into = read("into", text, capped("into", LINE_MAX));
  const deploys = list("deploys_checked", 100);
  const risks = list("risks", 200);
  const reask = read("reask", text, capped("reask", LINE_MAX));
  const version = read("version", text.max(64), (value) => value);
  const on_github = read("on_github", z.looseObject({ how: text }), ({ how }) => capped("on_github", LINE_MAX)(how));
  const isMerge = [pulls, head, into, deploys, risks, reask].some((value) => value !== null);

  const material = approvalMaterial.safeParse({
    summary,
    design_review,
    diff,
    merge: isMerge ? { pulls: pulls ?? [], head, into, deploys_checked: deploys ?? [], risks: risks ?? [], reask } : null,
    ...(version === null ? {} : { version }),
    ...(on_github === null ? {} : { on_github }),
    ...told,
    // 形の違う項目も、知らない項目と同じく名前だけを出す
    unknown_fields: [...Object.keys(fields).filter((name) => name !== "" && !known.has(name) && fields[name] !== null), ...broken].slice(0, 50).map((name) => cut(name, 100)),
    truncated: [...truncated].slice(0, 50),
  });
  return material.success ? { issue, step, what: cut(what, WHAT_MAX), digest: digestOf(issue, step, raw as object), material: material.data } : null;
}

/** リリースの確認（バージョンを出すか）と、リリースの PR のマージの承認の工程の名前 */
const RELEASE_STEP = "release";
const RELEASE_PULL_STEP = "release_pull";
/** `level` は、渡す答えの文に入れるバージョンの種類。`pr` はリリースの PR の番号で、リリースの確認では null */
export type ReleaseApproval = Approval & { level: string; pr: number | null };
const releaseSchema = z.looseObject({ name: text.min(1), reason: text.min(1), pulls: z.array(z.unknown()).nullish() });

const releasePullSchema = z.looseObject({ name: text.min(1), approval: z.looseObject({ pr: text, version: text.optional() }) });

/** リリースの承認を人に聞いている項目（`ndf supervisor --status`）の資料。資料は、リリースの PR の承認だけが `approval` の下に持つ。読めない形なら null */
export function releaseOf(item: unknown): ReleaseApproval | null {
  return z.looseObject({ approval: z.unknown().refine((value) => value !== undefined) }).safeParse(item).success ? releasePullOf(item) : versionOf(item);
}

/** リリースの PR を本番へマージするかの資料 */
function releasePullOf(item: unknown): ReleaseApproval | null {
  const read = releasePullSchema.safeParse(item).data;
  if (read === undefined) return null;
  const { name, approval: raw } = read;
  const number = /\/pull\/([1-9]\d*)$/.exec(raw.pr)?.[1];
  // 本番のブランチを戻す PR はバージョンを持たない。何のマージかは NDF の文で示す
  const what = raw.version === undefined || number === undefined ? raw["what"] : `リリースの PR #${number}（バージョン ${raw.version}）を本番へマージするか`;
  const approval = approvalOf(null, RELEASE_PULL_STEP, { ...raw, what });
  return approval === null ? null : { ...approval, level: name, pr: number === undefined ? null : Number(number) };
}

/** バージョンを出すかの資料 */
function versionOf(item: unknown): ReleaseApproval | null {
  const read = releaseSchema.safeParse(item).data;
  if (read === undefined) return null;
  const { name, reason, pulls, user_impact, level_reason, rollback } = read;
  // 材料を持たない前の版でも、含む PR の番号と題は出している
  const included_pulls = read["included_pulls"] ?? (pulls == null || pulls.length === 0 ? undefined : { state: "known", items: pulls });
  const told = Object.fromEntries(Object.entries({ user_impact, level_reason, included_pulls, rollback }).filter(([, value]) => value !== undefined));
  const approval = approvalOf(null, RELEASE_STEP, { what: reason, ...told });
  return approval === null ? null : { ...approval, digest: digestOf(null, RELEASE_STEP, { what: reason, level: name, ...told }), level: name, pr: null };
}
