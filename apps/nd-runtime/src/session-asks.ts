import { createHash } from "node:crypto";
import { NDF_ASK_LIST_ARGS, ndfAskAnswerArgs, ndfAskShowArgs } from "@nd-factory/contracts/ndf-run";
import { type ApprovalMaterial, ASK_ITEMS_MAX, ASK_URL_MAX, type AskMaterial, askMaterial, BRIEF_REVISIONS_MAX, clipAskExcerpt, type RequestBrief, requestBrief, VERIFY_STEPS_MAX, verifyMaterial } from "@nd-factory/contracts/rows/decisions";
import { askQuestionId, MALFORMED_FIELDS_MAX, type MalformedAsk } from "@nd-factory/contracts/rows/local/malformed-asks";
import { REDACTED, secretShapeIn } from "@nd-factory/contracts/secret-shapes";
import { githubRepo } from "@nd-factory/contracts/values";
import { redact } from "@nd-factory/core/redact";
import { z } from "zod";
import { type Approval, briefOf, canonical, cut } from "./approvals.ts";
import type { CommandRunner } from "./command.ts";
import { failureOf, OUTPUT_BROKEN, outputOf, waitsOf } from "./ndf-runs.ts";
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
// 材料へのリンク（ask.schema.json の link）。種類（kind）は見せ方を変えないので読まない
const link = z.looseObject({ url: text, title: text });
// 質問と検証依頼が同じに持つ欄。版と ID が先頭に、出した時刻・状態・会話・リポジトリが末尾に並ぶ
const askHead = {
  version: z.literal(ASK_VERSION),
  id: askQuestionId,
};
const askLifecycle = {
  asked_at: z.iso.datetime({ offset: true }),
  state: z.string(),
  session: z.string().nullish(),
  repo: z.string().nullish(),
  // 何回目の直し（`ndf ask revise`）の後か。返さない前の版の NDF がある。読めない形でも依頼は出す
  revision: z.int().min(0).nullish().catch(null),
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
  // 持たない前の版の NDF がある。読めない形でも質問は出す
  links: z.array(link).nullish().catch(null),
  // ndf supervisor が着手の条件の decide: から出した質問と、オーガナイザーの受け付けに置いた質問は、どの Issue についてかを持つ
  // 行の文（condition）と、設計の承認で書けるようになる移す先の設定（settings）は、読めなくても Issue の番号を失わない
  decide: z.looseObject({ issue: z.int().min(1), condition: z.string().nullish().catch(null), settings: z.looseObject({ rows: z.array(z.looseObject({ repository: githubRepo })) }).nullish().catch(null) }).nullish().catch(null),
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

/** 質問の中身。状態と回答は、待つ間に変わるので要約値に入れない。リンクは、あるときだけ足す（無い質問の要約値を変えない） */
const CONTENT = ["id", "source", "question", "blocked", "findings", "evidence", "options", "recommendation", "changes_if", "reversible", "asked_at"] as const;

/**
 * 回答を待つ質問 1 つの依頼の材料。`asker` は質問を出した会話の ID（分からなければ null）で、その会話を要対応に数える。
 * `repo` は質問を出したリポジトリのメインディレクトリ（分からなければ null）。質問はコンテナに 1 か所に置かれ、ほかのリポジトリの質問も並ぶ。
 * `about` は質問がどの Issue についてか（`repo` のリポジトリの番号。分からなければ null）。閉じていれば取り下げる。手元だけで使い、サーバーへは送らない
 */
export type AskApproval = Approval & { asker: string | null; repo: string | null; about: number | null };

/** 要約値に足す直しの番号。直した依頼だけに足し、読んだ番号と違う中身への回答を渡さない。直していない依頼の要約値は、`revision` を返さない版のまま変えない */
const revisedOf = (revision: number | null | undefined): { revision?: number } => (revision == null || revision === 0 ? {} : { revision });

type Omitted = NonNullable<ApprovalMaterial["omitted"]>[number];

/** 上限で切りながら、切った項目の名前と、件数を減らした数を覚える */
function cutter() {
  const names = new Set<string>();
  const omitted = new Map<Omitted["name"], number>();
  const mark = (name: string): void => void names.add(name);
  return {
    mark,
    line: (name: string, value: string, max = 2_000): string => {
      const out = cut(value, max);
      if (out.length < value.length) mark(name);
      return out;
    },
    items: <T>(name: Omitted["name"], values: readonly T[]): T[] => {
      const count = values.length - ASK_ITEMS_MAX;
      if (count > 0) {
        mark(name);
        // 比べる観点はどの選択肢も同じものを持つので、選択肢の数だけ足し合わせない
        omitted.set(name, Math.max(count, omitted.get(name) ?? 0));
      }
      return values.slice(0, ASK_ITEMS_MAX);
    },
    /** 承認資料に載せる形。減らしていなければ omitted を持たない */
    told: (): Pick<ApprovalMaterial, "truncated" | "omitted"> => ({
      truncated: [...names],
      ...(omitted.size === 0 ? {} : { omitted: [...omitted].map(([name, count]) => ({ name, count })) }),
    }),
  };
}

/** 形に合わず、依頼にできない質問か検証依頼。本文と値は持たない */
type Malformed = Omit<MalformedAsk, "container_id">;
type OnMalformed = (malformed: Malformed) => void;
const isObject = (raw: unknown): raw is Record<string, unknown> => typeof raw === "object" && raw !== null;

/** 合わない項目の名前。並びの番号は除く。比べる観点（compare）の下の名前は、質問を書いた会話が付けた文なので出さない */
function fieldOf(path: readonly PropertyKey[]): string {
  const names = path.filter((part): part is string => typeof part === "string");
  const free = names.indexOf("compare");
  return (free === -1 ? names : names.slice(0, free + 1)).join(".");
}

/** 形に合わない質問か検証依頼を知らせる。回答済みと取り下げたものは知らせない */
function tellMalformed(raw: unknown, kind: Malformed["kind"], { issues }: z.ZodError, onMalformed: OnMalformed): void {
  const { id, state } = isObject(raw) ? raw : {};
  if (typeof state === "string" && state !== "waiting") return;
  const fields = [...new Set(issues.map(({ path }) => fieldOf(path)))].filter((field) => field !== "").slice(0, MALFORMED_FIELDS_MAX);
  onMalformed({ question_id: askQuestionId.safeParse(id).data ?? null, kind, fields });
}

/** 回答を待つ検証依頼 1 つの依頼の材料。読めない形なら onMalformed に知らせて null。依頼は対象の Issue を指す */
function verificationOf(raw: unknown, onMalformed: OnMalformed): AskApproval | null {
  const parsed = verificationSchema.safeParse(raw);
  if (!parsed.success) tellMalformed(raw, "verify", parsed.error, onMalformed);
  const read = parsed.data;
  if (read === undefined || read.state !== "waiting") return null;
  const { request } = read;
  // 通知の題にだけ使う要約は、要約値に入れない
  const { headline: _headline, ...asked } = request as typeof request & { headline?: unknown };
  const digest = createHash("sha256").update(canonical({ step: VERIFY_STEP, question: { id: read.id, request: asked, asked_at: read.asked_at, ...revisedOf(read.revision) } })).digest("hex");
  // 切ってから伏せると、秘密の形が崩れて伏せ字に当たらない
  const r = redact(request) as typeof request;
  const { line, told } = cutter();
  const material = verifyMaterial.safeParse({
    question_id: read.id,
    title: line("title", r.title),
    target: { ref: request.target.ref, title: line("target", r.target.title), version: line("target", r.target.version) },
    purpose: line("purpose", r.purpose),
    why_you: line("why_you", r.why_you),
    cost: line("cost", r.cost),
    preparation: line("preparation", r.preparation),
    steps: r.steps.map((s) => ({ open: line("steps", s.open), do: line("steps", s.do), expect: line("steps", s.expect) })),
    rollback: line("rollback", r.rollback),
    asked_at: new Date(read.asked_at).toISOString(),
    ...(read.revision == null ? {} : { revision: read.revision }),
    ...(request.acceptance_test_id == null ? {} : { acceptance_test_id: request.acceptance_test_id }),
    has_condition: request.condition != null,
  });
  if (!material.success) {
    tellMalformed(raw, "verify", material.error, onMalformed);
    return null;
  }
  const issue = Number(request.target.ref.slice(1));
  const { other } = z.looseObject({ other: z.looseObject({ url: text }).nullish().catch(null) }).parse(r.target);
  const brief = briefOf({ ...r, short_id: read["short_id"], asks_for: "work", target: { ...r.target, url: other?.url } });
  return {
    asker: read.session ?? null,
    repo: read.repo ?? null,
    about: issue,
    issue,
    step: VERIFY_STEP,
    what: cut(r.title, 200),
    digest,
    material: { summary: null, design_review: null, diff: null, merge: null, ...(brief === null ? {} : { brief }), verify: material.data, unknown_fields: [], ...told() },
  };
}

/** `ndf supervisor` が設計の承認を求めた、着手の条件の行 */
const DESIGN_LINE = /^decide:\s*設計の承認/;

/** 設計の承認の質問の、Issue の番号と機能を移す先のリポジトリ。ほかの質問は null。移す先が上限を超えれば、一部だけを承認の記録にしないよう空にする */
function designOf(decide: z.infer<typeof questionSchema>["decide"]): AskMaterial["design"] | null {
  if (decide == null || !DESIGN_LINE.test(decide.condition ?? "")) return null;
  const targets = [...new Set((decide.settings?.rows ?? []).map(({ repository }) => repository))];
  return { issue: decide.issue, targets: targets.length > ASK_ITEMS_MAX ? [] : targets };
}

/** 回答を待つ質問か検証依頼 1 つの依頼の材料。読めない形なら onMalformed に知らせて null */
export function askOf(raw: unknown, onMalformed: OnMalformed = () => undefined): AskApproval | null {
  if (isObject(raw) && raw["kind"] === "verification") return verificationOf(raw, onMalformed);
  // 物でない行も、足りない項目の名前で知らせる
  const parsed = questionSchema.safeParse(isObject(raw) ? raw : {});
  if (!parsed.success) tellMalformed(raw, "ask", parsed.error, onMalformed);
  const read = parsed.data;
  if (read === undefined || read.state !== "waiting") return null;
  const links = read.links ?? [];
  const content = { ...Object.fromEntries(CONTENT.map((name) => [name, (read as Record<string, unknown>)[name] ?? null])), ...(links.length === 0 ? {} : { links }), ...revisedOf(read.revision) };
  const digest = createHash("sha256").update(canonical({ step: ASK_STEP, question: content })).digest("hex");
  // 切ってから伏せると、秘密の形が崩れて伏せ字に当たらない
  const q = redact(read) as typeof read;
  const { line, items, mark, told } = cutter();
  const orNull = (name: string, value: string | null | undefined): string | null => (value == null || value.trim() === "" ? null : line(name, value));
  const urlOf = (name: string, url: string | null | undefined): string | null => {
    if (url == null) return null;
    if (url.length <= ASK_URL_MAX) return url;
    mark(name);
    return null;
  };
  type Evidence = AskMaterial["evidence"][number];
  const design = designOf(read.decide);
  const material = askMaterial.safeParse({
    question_id: read.id,
    source: line("source", q.source, 100),
    question: line("question", q.question),
    blocked: line("blocked", q.blocked),
    findings: items("findings", q.findings).map((finding) => line("findings", finding)),
    evidence: [
      ...items("evidence", q.evidence).map((e, i): Evidence => {
        const { excerpt, clipped } = clipAskExcerpt(e.excerpt);
        if (clipped) mark("evidence");
        return {
          kind: e.kind,
          ref: line("evidence", e.ref, 500),
          command: orNull("evidence", e.command),
          note: orNull("evidence", e.note),
          url: urlOf("evidence", e.url),
          excerpt,
          clipped: e.clipped || clipped,
          redacted: e.redacted || e.excerpt !== read.evidence[i]?.excerpt,
        };
      }),
      ...items("links", q.links ?? []).map((l, i): Evidence => ({
        kind: "link",
        ref: line("links", l.title, 500),
        command: null,
        note: null,
        url: urlOf("links", l.url),
        excerpt: "",
        clipped: false,
        redacted: l.title !== links[i]?.title || l.url !== links[i]?.url,
      })),
    ],
    options: q.options.map((o) => ({
      label: o.label,
      changes: line("options", o.changes),
      compare: items("compare", Object.entries(o.compare ?? {}).filter(([, value]) => value.trim() !== "")).map(([name, value]) => ({ name: line("compare", name, 100), value: line("compare", value) })),
      sample: o.sample == null || o.sample.trim() === "" ? null : line("sample", o.sample, 4_000),
    })),
    recommendation: { option: q.recommendation.option, reason: line("recommendation", q.recommendation.reason) },
    changes_if: orNull("changes_if", q.changes_if),
    reversible: orNull("reversible", q.reversible),
    asked_at: new Date(read.asked_at).toISOString(),
    ...(read.revision == null ? {} : { revision: read.revision }),
    ...(design === null ? {} : { design }),
  });
  if (!material.success) {
    tellMalformed(raw, "ask", material.error, onMalformed);
    return null;
  }
  const about = read.decide?.issue ?? read.intake?.issue ?? null;
  const brief = briefOf(q);
  return { asker: read.session ?? null, repo: read.repo ?? null, about, issue: null, step: ASK_STEP, what: cut(q.question, 200), digest, material: { summary: null, design_review: null, diff: null, merge: null, ...(brief === null ? {} : { brief }), ask: material.data, unknown_fields: [], ...told() } };
}

/**
 * クローンの `ndf ask` の質問。`waiting` は回答を待つ質問と検証依頼の依頼の材料、`malformed` は形に合わず依頼にできないもの、
 * `ids` は回答済みと取り下げたものも含む、残っている質問の ID、`unknown` は待っているかもしれないのに形に合わず除いた数
 */
export type Asks = { waiting: AskApproval[]; malformed: Malformed[]; ids: ReadonlySet<string>; unknown: number };
const NO_ASKS: Asks = { waiting: [], malformed: [], ids: new Set(), unknown: 0 };
const idOf = (item: unknown): string[] => {
  const id = z.looseObject({ id: z.string() }).safeParse(item).data?.id;
  return id === undefined ? [] : [id];
};

/**
 * リポジトリのクローンで、質問と検証依頼を読む。`ndf ask` の無い版は空（会話は標準の質問で聞く）、読めなければ null、出力が壊れていれば OUTPUT_BROKEN。
 * 止める合図のほかでは投げない
 */
export async function readAsks(ndf: CommandRunner, path: string, signal?: AbortSignal): Promise<Asks | typeof OUTPUT_BROKEN | null> {
  try {
    const result = await ndf(NDF_ASK_LIST_ARGS, { cwd: path, timeoutMs: ASK_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
    if (result.code !== 0) return result.code === USAGE_ERROR_CODE ? NO_ASKS : null;
    const output = outputOf(listOutput, result.stdout);
    if (output === OUTPUT_BROKEN) return output;
    const malformed: Malformed[] = [];
    const { waits, unknown } = waitsOf(output.items, "state", "waiting", (item) => askOf(item, (one) => malformed.push(one)));
    return { waiting: waits, malformed, ids: new Set(output.items.flatMap(idOf)), unknown };
  } catch (error) {
    signal?.throwIfAborted();
    return isErrno(error, "ENOENT") ? NO_ASKS : null;
  }
}

/** `ndf ask show` の全文の、直した経緯の章の始まりと、その次の章の始まり */
const REVISIONS_HEAD = "\n\n## 直した経緯\n\n";
const REVISIONS_END = "\n\n## 状態\n";
/** 直し 1 回の始めの行（時刻と、あれば会話・理由）と、直した項目の行（前と後で 1 行ずつ） */
const REVISION_LINE = /^- \d+ 回目（([^（）、]+)(?:、会話 [^（）]*)?）: (.*)$/;
const REVISED_FIELD = /^ {2}- ([^（）]+)（([前後])）: /;

/** `ndf ask show` の全文から読んだ、直した経緯（古い順）。章が無いか、読めない形なら空 */
function revisionsOf(full: string): NonNullable<RequestBrief["revisions"]> {
  const start = full.lastIndexOf(REVISIONS_HEAD);
  if (start === -1) return [];
  const found: { at: string; reason: string; fields: string[] }[] = [];
  for (const row of (full.slice(start + REVISIONS_HEAD.length).split(REVISIONS_END)[0] ?? "").split("\n")) {
    const [, at, reason] = REVISION_LINE.exec(row) ?? [];
    const [, field, side] = REVISED_FIELD.exec(row) ?? [];
    const last = found.at(-1);
    if (at !== undefined && reason !== undefined) found.push({ at, reason, fields: [] });
    else if (last === undefined) return [];
    else if (field !== undefined) last.fields.push(...(side === "前" ? [field] : []));
    // 理由は 2 行以上に渡ることがある
    else last.reason += `\n${row}`;
  }
  const read = z.array(z.object({ at: z.iso.datetime({ offset: true }).transform((at) => new Date(at).toISOString()), reason: text, fields: z.array(text) })).safeParse(found);
  return read.data ?? [];
}

/** 決めた形のシークレットを含む文は、丸ごと伏せる。切ってから伏せると、形が崩れて当たらない */
const masked = (value: string): string => (secretShapeIn(value) === null ? value : REDACTED);

/** 直した依頼 1 つの前置きに、直した経緯を足す。経緯は `ndf ask list` に無いので、直した依頼だけ全文を読む。読めなければ、経緯の無いまま返す */
async function withRevisions(ndf: CommandRunner, path: string, ask: AskApproval, signal?: AbortSignal): Promise<AskApproval> {
  const { brief } = ask.material;
  const asked = ask.material.ask ?? ask.material.verify;
  if (brief === undefined || asked === undefined || !asked.revision) return ask;
  const result = await ndf(ndfAskShowArgs(asked.question_id), { cwd: path, timeoutMs: ASK_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  signal?.throwIfAborted();
  const shown = result?.code === 0 ? outputOf(z.looseObject({ summary: text }), result.stdout) : OUTPUT_BROKEN;
  if (shown === OUTPUT_BROKEN) return ask;
  // 一覧を読んだ後の直しは、次の回に新しい依頼として読む
  const all = revisionsOf(shown.summary).slice(0, asked.revision);
  const { line, mark, told } = cutter();
  if (all.length > BRIEF_REVISIONS_MAX) mark("revisions");
  const revisions = requestBrief.shape.revisions.safeParse(all.slice(-BRIEF_REVISIONS_MAX).map((r) => ({ ...r, reason: line("revisions", masked(r.reason)) }))).data;
  if (revisions === undefined) return ask;
  const truncated = [...(brief.truncated ?? []), ...told().truncated];
  return { ...ask, material: { ...ask.material, brief: { ...brief, revisions, ...(truncated.length === 0 ? {} : { truncated }) } } };
}

/** 依頼のうち直したものに、直した経緯を足す。止める合図のほかでは投げない */
export const tellRevisions = (ndf: CommandRunner, path: string, asks: readonly AskApproval[], signal?: AbortSignal): Promise<AskApproval[]> => Promise.all(asks.map((ask) => withRevisions(ndf, path, ask, signal)));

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
