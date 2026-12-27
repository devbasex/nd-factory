import { z } from "zod";

// コンテナの中で打つコマンドの形。機能のまとまりごとのファイルが使う

export const commandName = z.string().regex(/^[a-z]{1,32}$/);
export const commandArgs = z.array(z.string().max(65_536)).max(64);
export const commandCwd = z.string().regex(/^\//).max(1_024);

// コマンドを打つ操作の結果。error は、コマンドが終わらなかった理由（CommandRunner が投げる値の code）
export const commandOutcome = z.union([z.strictObject({ code: z.int(), stdout: z.string(), stderr: z.string() }), z.strictObject({ error: z.string().max(64) })]);
export type CommandOutcome = z.infer<typeof commandOutcome>;
