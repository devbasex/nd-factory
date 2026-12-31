import { z } from "zod";
import data from "../data/secret-tools.json" with { type: "json" };
import { secretCheckResult } from "./rows/local/secret-checks.ts";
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

// ---- 接続の確認の操作（docs/nd-factory/mission-scenario-checks.md の「種類ごとの案内と接続の確認」） ----

// 相手のサービスのデータを変えないと確かめた操作。HTTP は GET と、ここに載せた POST だけを、コマンドはここに載せたものだけを書ける。
// 足すときは、読むだけの根拠を設計書の表に書く
const READ_ONLY_POSTS: readonly string[] = ["https://slack.com/api/auth.test"];
const READ_ONLY_COMMANDS: readonly string[] = [
  "aws sts get-caller-identity --profile {profile}",
  "gcloud projects list --limit=1",
  "gcloud projects describe {GOOGLE_CLOUD_PROJECT}",
  "npm whoami --registry https://registry.npmjs.org/",
  "npm whoami --registry {registry}",
  "ssh-keygen -y -P  -f {SSH_PRIVATE_KEY_FILE}",
  "kubectl auth whoami",
  "psql -X -w -c SELECT 1",
];

// 失敗の見分け方 1 つ。上から順に照らし、code（HTTP の番号か終了コード）と text（応答かコマンドの出力にある語）の書いたものがすべて合えば、その結果にする。
// コマンドが出すのは、相手の文でなく、ここに書いた text か code である
const checkFailure = z.strictObject({ code: z.int().optional(), text: text.optional(), result: secretCheckResult.exclude(["connected"]) }).refine((rule) => rule.code !== undefined || rule.text !== undefined, { message: "code か text が要る" });
export type CheckFailure = z.infer<typeof checkFailure>;

const failures = z.array(checkFailure);
const secretCheck = z.discriminatedUnion("by", [
  // 読むだけで確かめる操作が無い
  z.strictObject({ by: z.literal("none") }),
  // url の頭の {名前} は、登録した URL に置き換える。header の値は、from の名前の値の前に prefix を付けたもの
  z
    .strictObject({ by: z.literal("http"), method: z.enum(["GET", "POST"]), url: z.string().regex(/^(?:https:\/\/|\{[A-Z_]+\}\/)/), header: z.strictObject({ name: text, prefix: text.optional(), from: secretName }), failures })
    .refine((check) => check.method === "GET" || READ_ONLY_POSTS.includes(check.url), { message: "読むだけと確かめていない操作" }),
  // args の {名前} は、コマンドが値かその場で決めるものに置き換える。offline は、どこにもつながず、通っても接続は未確認のもの
  z.strictObject({ by: z.literal("cli"), command: text, args: z.array(z.string()), offline: z.literal(true).optional(), failures }).refine((check) => READ_ONLY_COMMANDS.includes([check.command, ...check.args].join(" ")), { message: "読むだけと確かめていない操作" }),
]);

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
  // 接続の確認の操作か「無し」。書かなければ、ここで落ちる
  check: secretCheck,
}).refine((tool) => tool.labels.length === tool.names.length, { message: "labels と names の数が違う" })
  .refine(({ check, names }) => check.by !== "http" || [check.header.from, ...[...check.url.matchAll(/\{(\w+)\}/g)].map((found) => found[1])].every((name) => names.some((one) => one === name)), { message: "確認が、登録しない名前を読む" });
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
