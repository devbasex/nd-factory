import { z } from "zod";
import data from "../data/secret-tools.json" with { type: "json" };
import { secretDelivery, secretKind, secretName } from "./rows/secrets.ts";

// シークレットの登録で選べるツール（docs/nd-factory/detail/secrets.md の「登録で選べるツール」）。正本は data/secret-tools.json で、
// 読み込むときに形を照合する。フロントに出す名前と案内は、フロントの翻訳のファイルが id ごとに持つ

const common = {
  id: z.string().regex(/^[a-z][a-z0-9_]*$/),
  // 検索で当てる、フロントに出す名前のほかの呼び方
  aliases: z.array(z.string().min(1)).optional(),
};

// 登録するツール。names の値は、同じ型と渡し方で 1 つの欄からまとめて登録する。url は発行の場所か、その手順
const registered = z.strictObject({
  ...common,
  group: z.enum(["cloud", "ai", "package", "work", "connection"]),
  url: z.url({ protocol: /^https$/ }),
  names: z.array(secretName).min(1),
  kind: secretKind,
  delivery: secretDelivery,
});
// シークレットに登録せず、NDF の認証でログインするもの
const login = z.strictObject({ ...common, group: z.literal("login") });
// 登録を断るもの。url は代わりの方法の手順
const refused = z.strictObject({ ...common, group: z.literal("refused"), url: z.url({ protocol: /^https$/ }) });

export type RegisteredTool = z.infer<typeof registered>;
export type SecretTool = z.infer<typeof registered> | z.infer<typeof login> | z.infer<typeof refused>;

// フロントに並べる順
export const SECRET_TOOL_GROUPS = [...registered.shape.group.options, "login", "refused"] as const;

export const SECRET_TOOLS: readonly SecretTool[] = z
  .array(z.discriminatedUnion("group", [registered, login, refused]))
  .refine((tools) => new Set(tools.map((tool) => tool.id)).size === tools.length, { message: "id が重なる" })
  .parse(data);
