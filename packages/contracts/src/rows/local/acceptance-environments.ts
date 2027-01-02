import { z } from "zod";

// 受け入れテストを行う環境（docs/nd-factory/human-checks.md の「実機に合うかの見分け」）。始めた記録と、検証依頼の答えが同じ形を使う

export const deviceOs = z.enum(["macos", "windows", "linux", "chromeos", "ios", "android"]);
// 要る環境（NDF の「行える場所」）。os_device は特定の OS の実機、permission は権限の要る設定、occasion は場面が来たとき、unspecified は行える場所が Issue に書かれていないこと。os は OS が決まっているときだけ
export const requiredEnvironment = z.strictObject({ place: z.enum(["phone", "pc_browser", "os_device", "permission", "occasion", "unspecified"]), os: deviceOs.nullable(), note: z.string().min(1).max(500).nullable() });
// 「テスト開始」を押したブラウザーの環境。見分けられなければ、device は unknown、os と browser は null
export const actualEnvironment = z.strictObject({ device: z.enum(["phone", "tablet", "pc", "unknown"]), os: deviceOs.nullable(), browser: z.string().min(1).max(64).nullable() });

/** 代えたこと。要る環境の代わりに、実際の環境で行った */
export const substitution = z.strictObject({ required: requiredEnvironment, actual: actualEnvironment });
