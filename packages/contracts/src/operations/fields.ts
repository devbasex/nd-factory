import { z } from "zod";

// 操作のファイルが共に使う欄の形

// 時刻の欄
export const at = z.iso.datetime();

// 版の欄
export const version = z.int().min(1);

// 理由は任意（docs/nd-factory/detail/api.md の「承認する以外の答えの理由」）
export const optionalReason = z.string().min(1).max(10_000).optional();

// 任意の理由だけを持つ入力欄
export const REASON_FIELDS = z.strictObject({ reason: optionalReason });

// 1 人だけのチームに、人を招くか、プロジェクトを移そうとした（I37）
export const TEAM_SOLO = { code: "team_solo", status: 409, when: "always", ground: "corruption" } as const;
