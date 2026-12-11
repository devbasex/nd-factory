import { z } from "zod";
import { utcDateTime } from "./values.ts";

// セッションの状態の形（LocalSessionStatus）。NDF の statusline が書くファイル・nd ランタイム・サーバー・フロントエンドの 4 者が読む。
// 項目はどれも省け、欠けた項目は画面に出さない（issues/399/design-detail-shared.md の「セッションの状態の形」）。
// 会話の中身・フルパス・メールアドレスは入れない（書かないのは statusline の責務で、形では見分けない）

// status のファイルの大きさの上限（バイト）。超えたファイルは nd ランタイムが読まない
export const LOCAL_STATUS_MAX_BYTES = 4096;

// updated_at からこの秒を過ぎた status を、画面で「古い」として出す
export const LOCAL_STATUS_STALE_SECONDS = 300;

// 項目の形（上限は設計書の表のとおり）
const pct = z.number().min(0);
const updatedAt = utcDateTime;
const str = (max: number) => z.string().max(max);
const windowSize = z.int().min(1);

// 読む側の形。形に外れた項目だけを落とすため、項目ごとに optional と catch(undefined) を掛ける。物でない入れ物は入れ物ごと落とす
const lenient = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);

export const localSessionStatus = z.object({
  schema: z.literal(1),
  updated_at: lenient(updatedAt),
  model: z.object({ id: lenient(str(128)), display_name: lenient(str(128)) }).optional().catch(undefined),
  effort: lenient(str(32)),
  context: z.object({ used_percentage: lenient(pct), window_size: lenient(windowSize) }).optional().catch(undefined),
  cost_usd: lenient(pct),
  rate_limits: z.object({ five_hour_used_percentage: lenient(pct), seven_day_used_percentage: lenient(pct) }).optional().catch(undefined),
  claude_code_version: lenient(str(32)),
  workspace: z.object({ repository: lenient(str(128)), branch: lenient(str(256)) }).optional().catch(undefined),
  account_label: lenient(str(64)),
});

// 返す側の形（API の応答）。サーバーが parseLocalSessionStatus で整えた値を返すので、厳密に書く（JSON Schema と往復で合う）
export const localSessionStatusView = z.strictObject({
  schema: z.literal(1),
  updated_at: updatedAt.optional(),
  model: z.strictObject({ id: str(128).optional(), display_name: str(128).optional() }).optional(),
  effort: str(32).optional(),
  context: z.strictObject({ used_percentage: pct.optional(), window_size: windowSize.optional() }).optional(),
  cost_usd: pct.optional(),
  rate_limits: z.strictObject({ five_hour_used_percentage: pct.optional(), seven_day_used_percentage: pct.optional() }).optional(),
  claude_code_version: str(32).optional(),
  workspace: z.strictObject({ repository: str(128).optional(), branch: str(256).optional() }).optional(),
  account_label: str(64).optional(),
});

export type LocalSessionStatus = {
  schema: 1;
  updated_at?: string;
  model?: { id?: string; display_name?: string };
  effort?: string;
  context?: { used_percentage?: number; window_size?: number };
  cost_usd?: number;
  rate_limits?: { five_hour_used_percentage?: number; seven_day_used_percentage?: number };
  claude_code_version?: string;
  workspace?: { repository?: string; branch?: string };
  account_label?: string;
};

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
