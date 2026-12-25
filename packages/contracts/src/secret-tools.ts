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
// labels は names と同じ順の「何の値か」、description は用途の欄に初めから入れる文。summary は、labels を並べると一覧の 1 行に収まらないか、登録で入力するものが labels と違うツールだけが持つまとめ
const registered = z.strictObject({
  ...common,
  group: z.enum(["cloud", "ai", "package", "work", "connection"]),
  url: z.url({ protocol: /^https$/ }),
  names: z.array(secretName).min(1),
  labels: z.array(z.strictObject({ ja: text, en: text })),
  summary: z.strictObject({ ja: text, en: text }).optional(),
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

/** 登録で指せるツールの ID。シークレットに登録しないツール（ログインと断るもの）は含めない */
export const registeredToolId = z.enum(SECRET_TOOLS.flatMap((tool) => ("names" in tool ? [tool.id] : [])));

type ToolOwner = { readonly name: string; readonly tool?: string | undefined };

/** シークレットのツールの ID。前からの行は tool を持たないので、名前がツールの決まった名前なら、そのツールとする */
export const toolIdOf = ({ name, tool }: ToolOwner): string | null => tool ?? toolOfName(name);

/** AI に渡す文に添える「ツールの名前 の 何の値か」。名前を変えて登録し、どの値かが決まらなければツールの名前だけ。ツールが分からなければ null */
export function toolLabelOf(secret: ToolOwner): string | null {
  const id = toolIdOf(secret);
  const tool = SECRET_TOOLS.find((one) => one.id === id);
  if (tool === undefined) return null;
  if (!("names" in tool)) return tool.name.ja;
  const label = tool.names.length === 1 ? tool.labels[0] : tool.labels[tool.names.indexOf(secret.name)];
  return label === undefined ? tool.name.ja : `${tool.name.ja} の ${label.ja}`;
}
