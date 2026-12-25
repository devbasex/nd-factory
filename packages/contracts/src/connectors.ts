import { z } from "zod";
import data from "../data/connectors.json" with { type: "json" };
import { FEATURE_FLAG_NAMES } from "./feature-flags.ts";
import { connectorAccess, connectorId } from "./rows/connectors.ts";

// コネクタの種類の宣言（docs/nd-factory/connectors.md の「種類の宣言」）。正本は data/connectors.json で、読み込むときに形を照合する。
// フロント・API・コネクタの中継が同じ宣言を読む。出す道具と送る先は、ここにあるものだけである

const text = z.string().min(1);
const localized = z.strictObject({ ja: text, en: text });
const isUnique = (values: readonly string[]): boolean => new Set(values).size === values.length;

const connector = z
  .strictObject({
    id: connectorId,
    name: localized,
    // 何に使うか
    use: localized,
    // oauth は相手の許可のページへ移る型、login は本人のログインを預ける型
    type: z.enum(["oauth", "login"]),
    // アプリの登録。auto は自動の登録、team はチームのオーナーが登録する
    app: z.enum(["auto", "team"]),
    // 中継が送ってよい URL。mcp は道具の呼び出し、token は token の更新、revoke は取り消し
    endpoints: z.array(z.strictObject({ use: z.enum(["mcp", "token", "revoke"]), url: z.url({ protocol: /^https$/ }) })).min(1),
    // 読むだけのときと、書くときに相手へ求める権限
    scopes: z.strictObject({ read: z.array(text), write: z.array(text) }),
    // 読む・書くの区別は、相手の印（readOnlyHint）でなくこの宣言を正とする
    tools: z.array(z.strictObject({ name: text, access: connectorAccess })).min(1).refine((tools) => isUnique(tools.map((tool) => tool.name)), { message: "道具の名前が重なる" }),
    flag: z.enum(FEATURE_FLAG_NAMES),
  })
  .refine(({ id, flag }) => flag === `connectors.${id}`, { message: "flag は connectors.<id>" });

export type Connector = z.infer<typeof connector>;
export type ConnectorTool = Connector["tools"][number];

export const connectors = z.array(connector).refine((all) => isUnique(all.map(({ id }) => id)), { message: "id が重なる" });
export const CONNECTORS: readonly Connector[] = connectors.parse(data);

/** 使える種類。flags は本人に効く値で、全体のトグルか種類のトグルが On と分からなければ出さない */
export const connectorsOn = (flags: ReadonlyMap<string, boolean>): readonly Connector[] => (flags.get("connectors") === true ? CONNECTORS.filter(({ flag }) => flags.get(flag) === true) : []);

/** 宣言にある道具。無ければ null で、中継は一覧に出さず、送りもしない */
export const connectorToolOf = ({ tools }: Pick<Connector, "tools">, name: string): ConnectorTool | null => tools.find((tool) => tool.name === name) ?? null;

/** 宣言にある URL か。問い合わせの文字列・認証の欄・断片が付いたものも、宣言と違う URL として断る */
export function isConnectorEndpoint({ endpoints }: Pick<Connector, "endpoints">, url: string): boolean {
  const href = URL.parse(url)?.href;
  return href !== undefined && endpoints.some((endpoint) => new URL(endpoint.url).href === href);
}
