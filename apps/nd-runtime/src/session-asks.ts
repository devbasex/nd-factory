import { createHash } from "node:crypto";
import { NDF_ASK_LIST_ARGS, ndfAskAnswerArgs } from "@nd-factory/contracts/ndf-run";
import { type AskMaterial, askMaterial, clipAskExcerpt, VERIFY_STEPS_MAX, verifyMaterial } from "@nd-factory/contracts/rows/decisions";
import { redact } from "@nd-factory/core/redact";
import { z } from "zod";
import { type Approval, canonical, cut } from "./approvals.ts";
import type { CommandRunner } from "./command.ts";
import { failureOf } from "./ndf-runs.ts";
import { isErrno } from "./state.ts";

// セッションのコンテナの中の会話が `ndf ask` で出した、回答を待つ質問と検証依頼を読み、回答を渡す
// （docs/nd-factory/detail/decisions.md の「質問を会話の中で受ける」と「検証依頼」）。
// 質問は、承認と同じ依頼（区分 ask）に、検証依頼は区分 verify の依頼にして送る。要約値は、伏せ字の前・切る前の質問から計算する

/** 質問の依頼の工程の名前。API は、この名前で区分 ask にする */
export const ASK_STEP = "ask";
/** 検証依頼の依頼の工程の名前。API は、この名前で区分 verify にする。`ndf run` の工程の名前（verify など）と重ならない名前にする */
const VERIFY_STEP = "ask_verification";
/** 1 回の `ndf ask` を待つ上限（ミリ秒） */
const ASK_TIMEOUT_MS = 30_000;
/** `ndf` が引数の誤りで終わったときの終了コード。`ndf ask` の無い版は、これで止まる */
const USAGE_ERROR_CODE = 2;
/** 知っている質問の形の版（NDF の schemas/ask.schema.json の version） */
const ASK_VERSION = 1;

const text = z.string().min(1);
const option = z.looseObject({ label: text, changes: text, compare: z.record(z.string(), z.string()).nullish(), sample: z.string().nullish() });
const evidence = z.looseObject({
  kind: z.enum(["file", "issue", "output"]),
  ref: text,
  command: z.string().nullish(),
  note: z.string().nullish(),
  url: z.string().nullish(),
  excerpt: z.string(),
  clipped: z.boolean(),
  redacted: z.boolean(),
});
// 質問と検証依頼が同じに持つ欄。版と ID が先頭に、出した時刻・状態・会話・リポジトリが末尾に並ぶ
const askHead = {
  version: z.literal(ASK_VERSION),
  id: z.string().regex(/^[0-9a-f]{32}$/),
};
const askLifecycle = {
  asked_at: z.iso.datetime({ offset: true }),
  state: z.string(),
  session: z.string().nullish(),
  repo: z.string().nullish(),
};
const questionSchema = z.looseObject({
  ...askHead,
  source: text,
  question: text,
  blocked: text,
  findings: z.array(text).min(1),
  evidence: z.array(evidence).min(1),
  options: z.array(option).min(2).max(4),
  recommendation: z.looseObject({ option: text, reason: text }),
  changes_if: z.string().nullish(),
  reversible: z.string().nullish(),
  // ndf supervisor が着手の条件の decide: から出した質問と、オーガナイザーの受け付けに置いた質問は、どの Issue についてかを持つ
  decide: z.looseObject({ issue: z.int().min(1) }).nullish().catch(null),
  intake: z.looseObject({ issue: z.int().min(1).nullish() }).nullish().catch(null),
  ...askLifecycle,
});
// 検証依頼（NDF 12.4.6 から。ask.schema.json の verification）。書式の欄は request が持つ
const verificationSchema = z.looseObject({
  ...askHead,
  kind: z.literal("verification"),
  request: z.looseObject({
    title: text,
    target: z.looseObject({ ref: z.string().regex(/^#\d+$/), title: text, version: text }),
    purpose: text,
    why_you: text,
    cost: text,
    preparation: text,
    steps: z.array(z.looseObject({ open: text, do: text, expect: text })).min(1).max(VERIFY_STEPS_MAX),
    rollback: text,
    // 着手の条件の行と、受け入れテストの行の ID（devbasex/ai-plugins#7247）。条件の行の無い依頼と、ID を持たない前の NDF では無い
    condition: z.string().nullish(),
    acceptance_test_id: z.string().nullish(),
  }),
  ...askLifecycle,
});
const listOutput = z.looseObject({ items: z.array(z.unknown()) });

/** 質問の中身。状態と回答は、待つ間に変わるので要約値に入れない */
const CONTENT = ["id", "source", "question", "blocked", "findings", "evidence", "options", "recommendation", "changes_if", "reversible", "asked_at"] as const;

/**
 * 回答を待つ質問 1 つの依頼の材料。`asker` は質問を出した会話の ID（分からなければ null）で、その会話を要対応に数える。
 * `repo` は質問を出したリポジトリのメインディレクトリ（分からなければ null）。質問はマシンに 1 か所に置かれ、ほかのリポジトリの質問も並ぶ。
 * `about` は質問がどの Issue についてか（`repo` のリポジトリの番号。分からなければ null）。閉じていれば取り下げる。手元だけで使い、サーバーへは送らない
 */
export type AskApproval = Approval & { asker: string | null; repo: string | null; about: number | null };

/** 回答を待つ検証依頼 1 つの依頼の材料。読めない形なら null。依頼は対象の Issue を指す */
function verificationOf(raw: unknown): AskApproval | null {
  const read = verificationSchema.safeParse(raw).data;
  if (read === undefined || read.state !== "waiting") return null;
  const { request } = read;
  const digest = createHash("sha256").update(canonical({ step: VERIFY_STEP, question: { id: read.id, request, asked_at: read.asked_at } })).digest("hex");
  // 切ってから伏せると、秘密の形が崩れて伏せ字に当たらない
  const r = redact(request) as typeof request;
  const line = (value: string): string => cut(value, 2_000);
  const material = verifyMaterial.safeParse({
    question_id: read.id,
    title: line(r.title),
    target: { ref: request.target.ref, title: line(r.target.title), version: line(r.target.version) },
    purpose: line(r.purpose),
    why_you: line(r.why_you),
    cost: line(r.cost),
    preparation: line(r.preparation),
    steps: r.steps.map((s) => ({ open: line(s.open), do: line(s.do), expect: line(s.expect) })),
    rollback: line(r.rollback),
    asked_at: new Date(read.asked_at).toISOString(),
    ...(request.acceptance_test_id == null ? {} : { acceptance_test_id: request.acceptance_test_id }),
    has_condition: request.condition != null,
  });
  if (!material.success) return null;
  const issue = Number(request.target.ref.slice(1));
  return {
    asker: read.session ?? null,
    repo: read.repo ?? null,
    about: issue,
    issue,
    step: VERIFY_STEP,
    what: cut(r.title, 200),
    digest,
    material: { summary: null, design_review: null, diff: null, merge: null, verify: material.data, unknown_fields: [], truncated: [] },
  };
}

/** 回答を待つ質問か検証依頼 1 つの依頼の材料。読めない形なら null */
export function askOf(raw: unknown): AskApproval | null {
  if (typeof raw === "object" && raw !== null && (raw as { kind?: unknown }).kind === "verification") return verificationOf(raw);
  const read = questionSchema.safeParse(raw).data;
  if (read === undefined || read.state !== "waiting") return null;
  const content = Object.fromEntries(CONTENT.map((name) => [name, (read as Record<string, unknown>)[name] ?? null]));
  const digest = createHash("sha256").update(canonical({ step: ASK_STEP, question: content })).digest("hex");
  // 切ってから伏せると、秘密の形が崩れて伏せ字に当たらない
  const q = redact(read) as typeof read;
  const line = (value: string): string => cut(value, 2_000);
  const orNull = (value: string | null | undefined): string | null => (value == null || value.trim() === "" ? null : line(value));
  const material = askMaterial.safeParse({
    question_id: read.id,
    source: cut(q.source, 100),
    question: line(q.question),
    blocked: line(q.blocked),
    findings: q.findings.slice(0, 20).map(line),
    evidence: q.evidence.slice(0, 20).map((e, i): AskMaterial["evidence"][number] => {
      const { excerpt, clipped } = clipAskExcerpt(e.excerpt);
      return {
        kind: e.kind,
        ref: cut(e.ref, 500),
        command: orNull(e.command),
        note: orNull(e.note),
        url: e.url == null ? null : cut(e.url, 500),
        excerpt,
        clipped: e.clipped || clipped,
        redacted: e.redacted || e.excerpt !== read.evidence[i]?.excerpt,
      };
    }),
    options: q.options.map((o) => ({
      label: o.label,
      changes: line(o.changes),
      compare: Object.entries(o.compare ?? {})
        .filter(([, value]) => value.trim() !== "")
        .slice(0, 20)
        .map(([name, value]) => ({ name: cut(name, 100), value: line(value) })),
      sample: o.sample == null || o.sample.trim() === "" ? null : cut(o.sample, 4_000),
    })),
    recommendation: { option: q.recommendation.option, reason: line(q.recommendation.reason) },
    changes_if: orNull(q.changes_if),
    reversible: orNull(q.reversible),
    asked_at: new Date(read.asked_at).toISOString(),
  });
  if (!material.success) return null;
  const about = read.decide?.issue ?? read.intake?.issue ?? null;
  return { asker: read.session ?? null, repo: read.repo ?? null, about, issue: null, step: ASK_STEP, what: cut(q.question, 200), digest, material: { summary: null, design_review: null, diff: null, merge: null, ask: material.data, unknown_fields: [], truncated: [] } };
}

/** クローンの `ndf ask` の質問。`waiting` は回答を待つ質問と検証依頼の依頼の材料、`ids` は回答済みと取り下げたものも含む、残っている質問の ID */
export type Asks = { waiting: AskApproval[]; ids: ReadonlySet<string> };
const NO_ASKS: Asks = { waiting: [], ids: new Set() };
const idOf = (item: unknown): string[] => {
  const id = z.looseObject({ id: z.string() }).safeParse(item).data?.id;
  return id === undefined ? [] : [id];
};

/**
 * リポジトリのクローンで、質問と検証依頼を読む。`ndf ask` の無い版は空（会話は標準の質問で聞く）、読めなければ null。
 * 止める合図のほかでは投げない
 */
export async function readAsks(ndf: CommandRunner, path: string, signal?: AbortSignal): Promise<Asks | null> {
  try {
    const result = await ndf(NDF_ASK_LIST_ARGS, { cwd: path, timeoutMs: ASK_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
    if (result.code !== 0) return result.code === USAGE_ERROR_CODE ? NO_ASKS : null;
    const output = listOutput.safeParse(JSON.parse(result.stdout));
    if (!output.success) return null;
    const { items } = output.data;
    return { waiting: items.flatMap((item) => askOf(item) ?? []), ids: new Set(items.flatMap(idOf)) };
  } catch (error) {
    signal?.throwIfAborted();
    return isErrno(error, "ENOENT") ? NO_ASKS : null;
  }
}

/** 回答を打った結果。`ok` は効いたか、先に同じ回答が効いていた。`closed` は取り下げたか違う回答が先に効いた。`failed` は打てなかった */
export type AskAnswerResult = { state: "ok" | "closed" | "failed"; text: string | null };

/** 回答を渡す。同じ回答を 2 回渡しても、NDF は 1 回だけ効かせる。止める合図のほかでは投げない */
export async function answerAsk(ndf: CommandRunner, path: string, answer: Parameters<typeof ndfAskAnswerArgs>[0], signal?: AbortSignal): Promise<AskAnswerResult> {
  try {
    const result = await ndf(ndfAskAnswerArgs(answer), { cwd: path, timeoutMs: ASK_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
    if (result.code === 0) return { state: "ok", text: null };
    const { kind, text } = failureOf(result);
    return { state: kind === "precondition" ? "closed" : "failed", text };
  } catch (error) {
    signal?.throwIfAborted();
    return { state: "failed", text: isErrno(error, "ETIMEDOUT") ? "ndf が時間内に戻らなかった" : "ndf を起動できなかった" };
  }
}
