import { z } from "zod";
import { issueTracker, utcDateTime } from "./values.ts";

// セッションの状態の形（LocalSessionStatus）。書くのは Claude Code の statusLine が呼ぶ nd ランタイムの
// `statusline`（apps/nd-runtime/src/statusline.ts）で、送る側の nd ランタイム・サーバー・フロントエンドの 3 者が読む。
// 項目はどれも省け、欠けた項目はフロントに出さない（docs/nd-factory/detail/local-conversation.md の「ページの置き方」）。
// 会話の中身・フルパス・メールアドレスは入れない（書かないのは nd ランタイムの `statusline` の責務で、形では見分けない）

// status のファイルの大きさの上限（バイト）。超えたファイルは nd ランタイムが読まない
export const LOCAL_STATUS_MAX_BYTES = 4096;

// updated_at からこの秒を過ぎた status を、フロントで「古い」として出す
export const LOCAL_STATUS_STALE_SECONDS = 300;

// 使用率の注意と警告のしきい値（%）
const NOTE_FROM = 80;
const WARN_FROM = 95;

export type UsageLevel = "plain" | "note" | "warn";

// 使用率の見せ方。フロントと端末の 1 行が同じ決まりで出す。無い値と範囲の外の値は null
export function usageLevel(used: number | undefined): { percent: number; level: UsageLevel } | null {
  if (used === undefined || !(used >= 0 && used <= 100)) return null;
  return { percent: Math.floor(used), level: used >= WARN_FROM ? "warn" : used >= NOTE_FROM ? "note" : "plain" };
}

// token の量の表し方。1,000 未満はそのまま、100 万未満は `252k`、100 万以上は `1.2M`、1,000 万以上は `42M`。切り替えのしきい値に届く前に届いたと見せないよう、端数は切り捨てる
export function tokensText(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 1_000_000) return `${Math.floor(tokens / 1_000)}k`;
  if (tokens < 10_000_000) return `${(Math.floor(tokens / 100_000) / 10).toFixed(1)}M`;
  return `${Math.floor(tokens / 1_000_000)}M`;
}

// reached は、量が NDF の運用上限に達したこと
export type ContextLevel = UsageLevel | "reached";

// コンテキストの見せ方。フロントと端末の 1 行が同じ決まりで出す。量を送らない古い nd ランタイムの値は、使用率とウィンドウの大きさから逆算する。
// 運用上限が届いていれば、量に並べる。判断開始の値からは、使用率が低くても注意にする。量が分からなければ null
export function contextUsage(context: LocalSessionStatus["context"]): { text: string; level: ContextLevel } | null {
  const { used_tokens: sent, used_percentage: percentage, window_size: size, decide_from: decideFrom, limit } = context ?? {};
  const used = usageLevel(percentage);
  const estimated = used === null || percentage === undefined || size === undefined ? undefined : Math.round((percentage * size) / 100);
  const tokens = sent ?? estimated;
  if (tokens === undefined) return null;
  const text = limit === undefined ? tokensText(tokens) : `${tokensText(tokens)} / ${tokensText(limit)}`;
  if (limit !== undefined && tokens >= limit) return { text, level: "reached" };
  const level = used?.level ?? "plain";
  return { text, level: level === "plain" && decideFrom !== undefined && tokens >= decideFrom ? "note" : level };
}

// 項目の定義（並びと上限は設計書の表のとおり）。読む側と返す側の形と公開の型は、どれもこの 1 か所から組み立てる。
// 値は項目の形か、入れ物を持つ項目なら中の項目の定義
const str = (max: number) => z.string().max(max);
const pct = z.number().min(0);
// コミットの 16 進の ID（短い形も受ける）。フロントがファイルのリンクに使う（#624）
const commit = z.string().regex(/^[0-9a-f]{7,40}$/);

const fields = {
  updated_at: utcDateTime,
  model: { id: str(128), display_name: str(128) },
  effort: str(32),
  // decide_from と limit は、`ndf relay context resolve` が返す判断開始の値と運用上限
  context: { used_tokens: z.int().min(0), used_percentage: pct, window_size: z.int().min(1), decide_from: z.int().min(1), limit: z.int().min(1) },
  // 従量で払うセッションの費用。月額固定か、どちらか分からないセッションには付けない。
  // 前の nd ランタイムは、どちらでも API 換算の額を `cost_usd` で送る。知らない項目として落ちるので、フロントに出ない（#884）
  usd_metered: pct,
  rate_limits: { five_hour_used_percentage: pct, seven_day_used_percentage: pct },
  claude_code_version: str(32),
  // tracker はリポジトリのチケットの管理先。GitHub でないときだけ付き、前の nd ランタイムは送らない（#2359）
  workspace: { repository: str(128), branch: str(256), commit, tracker: issueTracker },
  account_label: str(64),
};

type Leaves = Record<string, z.ZodType>;
type Fields = Record<string, z.ZodType | Leaves>;

// 入れ物の中の項目に、同じ組み立て方を当てる
function mapLeaves<R>(leaves: Leaves, leaf: (schema: z.ZodType) => R): Record<string, R> {
  return Object.fromEntries(Object.entries(leaves).map(([key, schema]) => [key, leaf(schema)]));
}

// 項目ごとに、項目の形と入れ物の組み立て方を変えて当てる
function mapFields<R>(source: Fields, leaf: (schema: z.ZodType) => R, group: (leaves: Leaves) => R): Record<string, R> {
  return Object.fromEntries(Object.entries(source).map(([key, value]) => [key, value instanceof z.ZodType ? leaf(value) : group(value)]));
}

// 返す側の形の項目の型（どれも省け、入れ物は知らない項目を許さない）。LocalSessionStatus は z.infer でここから導く
type ViewShape<F extends Fields> = {
  [K in keyof F]: F[K] extends z.ZodType ? z.ZodOptional<F[K]> : F[K] extends Leaves ? z.ZodOptional<z.ZodObject<ViewShape<F[K]>, z.core.$strict>> : never;
};
const optional = (schema: z.ZodType) => schema.optional();
const viewShape = <F extends Fields>(source: F) =>
  mapFields(source, optional, (leaves) => z.strictObject(mapLeaves(leaves, optional)).optional()) as ViewShape<F>;

// 読む側の形。形に外れた項目だけを落とすため、項目ごとに optional と catch(undefined) を掛ける。物でない入れ物は入れ物ごと落とす
const lenient = (schema: z.ZodType) => schema.optional().catch(undefined);

export const localSessionStatus = z.object({
  schema: z.literal(1),
  ...mapFields(fields, lenient, (leaves) => lenient(z.object(mapLeaves(leaves, lenient)))),
});

// 返す側の形（API の応答）。サーバーが parseLocalSessionStatus で整えた値を返すので、厳密に書く（JSON Schema と往復で合う）
export const localSessionStatusView = z.strictObject({
  schema: z.literal(1),
  ...viewShape(fields),
});

export type LocalSessionStatus = z.infer<typeof localSessionStatusView>;

// 値の無い項目（undefined）と、項目が 1 つも残らなかった入れ物を落とす。値は書き換えない
function pruned(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (typeof v === "object" && v !== null) {
      const inner = pruned(v as Record<string, unknown>);
      if (Object.keys(inner).length > 0) out[key] = inner;
      continue;
    }
    out[key] = v;
  }
  return out;
}

// 受けた値を LocalSessionStatus に読む。物でないか schema が 1 でなければ null。
// 知らない項目は落とし、形に外れた項目はその項目だけを落とす（ほかの項目は残す）。値を書き換えない（丸め・切り詰めをしない）
export function parseLocalSessionStatus(value: unknown): LocalSessionStatus | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const parsed = localSessionStatus.safeParse(value);
  if (!parsed.success) return null;
  return pruned(parsed.data) as LocalSessionStatus;
}
