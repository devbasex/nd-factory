import { z } from "zod";
import data from "../data/secret-tools.json" with { type: "json" };
import { secretDelivery, secretDescription, secretKind, secretName, secretToolId } from "./rows/secrets.ts";

// シークレットの登録で選べるツール（docs/nd-factory/detail/secrets.md の「登録で選べるツール」）。正本は data/secret-tools.json で、
// 読み込むときに形を照合する。今のフロントに出す名前と案内は、フロントの翻訳のファイルが id ごとに持つ

const text = z.string().min(1);

const common = {
  id: secretToolId,
  // ツールの名前。何の値か（labels）と並べて出す
  name: z.strictObject({ ja: text, en: text }),
  // 検索で当てる、フロントに出す名前のほかの呼び方
  aliases: z.array(z.string().min(1)).optional(),
};

// 登録するツール。names の値は、同じ型と渡し方で 1 つの欄からまとめて登録する。url は発行の場所か、その手順。
// labels は names と同じ順の「何の値か」、description は用途の欄に初めから入れる文
const registered = z.strictObject({
  ...common,
  group: z.enum(["cloud", "ai", "package", "work", "connection"]),
  url: z.url({ protocol: /^https$/ }),
  names: z.array(secretName).min(1),
  labels: z.array(z.strictObject({ ja: text, en: text })),
  kind: secretKind,
  delivery: secretDelivery,
  description: z.strictObject({ ja: secretDescription, en: secretDescription }),
}).refine((tool) => tool.labels.length === tool.names.length, { message: "labels と names の数が違う" });
// シークレットに登録せず、NDF の認証でログインするもの
const login = z.strictObject({ ...common, group: z.literal("login") });
// 登録を断るもの。url は代わりの方法の手順
const refused = z.strictObject({ ...common, group: z.literal("refused"), url: z.url({ protocol: /^https$/ }) });

export type RegisteredTool = z.infer<typeof registered>;
export type SecretTool = z.infer<typeof registered> | z.infer<typeof login> | z.infer<typeof refused>;

// フロントに並べる順
export const SECRET_TOOL_GROUPS = [...registered.shape.group.options, "login", "refused"] as const;

export const secretTools = z
  .array(z.discriminatedUnion("group", [registered, login, refused]))
  .refine((tools) => new Set(tools.map((tool) => tool.id)).size === tools.length, { message: "id が重なる" });
export const SECRET_TOOLS: readonly SecretTool[] = secretTools.parse(data);

/** 名前がツールの決まった名前なら、そのツールの ID */
export const toolOfName = (name: string): string | null => SECRET_TOOLS.find((tool) => "names" in tool && tool.names.includes(name))?.id ?? null;
