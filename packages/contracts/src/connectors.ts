import { z } from "zod";
import data from "../data/connectors.json" with { type: "json" };
import { FEATURE_FLAG_NAMES } from "./feature-flags.ts";
import { connectorAccess, type ConnectorConnectionRow, connectorId } from "./rows/connectors.ts";

// コネクタの種類の宣言（docs/nd-factory/connectors.md の「種類の宣言」）。正本は data/connectors.json で、読み込むときに形を照合する。
// フロント・API・コネクタの中継が同じ宣言を読む。出す道具と送る先は、ここにあるものだけである

const text = z.string().min(1);
const localized = z.strictObject({ ja: text, en: text });
const isUnique = (values: readonly string[]): boolean => new Set(values).size === values.length;

const common = {
  id: connectorId,
  name: localized,
  // 何に使うか
  use: localized,
  flag: z.enum(FEATURE_FLAG_NAMES),
};
// 読む・書くの区別は、相手の印（readOnlyHint）でなくこの宣言を正とする
// label は確認に出す操作の名前、target は渡す値のうち書く先を指す項目の名前
const tool = z.strictObject({ name: text, access: connectorAccess, label: localized, target: text.optional() });
const uniqueTools = <T extends typeof tool>(one: T) => z.array(one).min(1).refine((tools) => isUnique(tools.map(({ name }) => name)), { message: "道具の名前が重なる" });

// 公式の MCP サーバーを使えない種類の道具の呼び出し。中継が GET で送る。url の {名前} は渡す値で埋め、残りの値は問い合わせの文字列にする。
// description と input_schema は AI が読む。中継は、input_schema に合わない値を送らない
const restCall = z
  .strictObject({
    url: z.string().regex(/^https:\/\/[a-z0-9.-]+\/[^?#]*$/),
    description: text,
    input_schema: z.strictObject({ type: z.literal("object"), properties: z.record(text, z.looseObject({ type: text, description: text })), required: z.array(text), additionalProperties: z.literal(false) }),
  })
  .refine(({ url, input_schema }) => [...url.matchAll(/\{(\w+)\}/g)].every(([, name]) => input_schema.required.includes(name!)), { message: "URL に入れる値は、必ず渡す値にする" });

// 相手の許可のページへ移る型
const oauthConnector = z
  .strictObject({
    ...common,
    type: z.literal("oauth"),
    // アプリの登録。auto は自動の登録、team はチームのオーナーが登録する
    app: z.enum(["auto", "team"]),
    // アプリの ID と秘密の送り方。basic は HTTP の Basic 認証。無ければフォームに入れる
    client_auth: z.literal("basic").optional(),
    // 相手の URL。mcp は道具の呼び出し、token は token の受け取りと更新、refresh は更新だけの URL が別にある相手の更新、revoke は取り消し、register はアプリの自動の登録。
    // authorize は本人のブラウザーが開く許可のページで、サーバーからは送らない
    // server は、道具ごとに MCP サーバーが違う相手だけが持つ名前で、道具の server と合う mcp へ送る
    endpoints: z.array(z.strictObject({ use: z.enum(["mcp", "token", "refresh", "revoke", "authorize", "register"]), server: text.optional(), url: z.url({ protocol: /^https$/ }) })).min(1),
    // 許可のページの URL に足す、相手だけの値
    authorize_params: z.record(text, text).optional(),
    // 本人が許可のページで権限を 1 つずつ外せる相手。返った scope が求めた権限に足りなければ、接続を保存しない
    partial_grants: z.literal(true).optional(),
    // token 1 つの取り消しが、本人が同じアプリに与えた許可をすべて無効にする相手。切断のときに 1 回だけ送り、保存しない token では送らない
    revokes_all: z.literal(true).optional(),
    // 最初の許可が書く権限も含む相手。本人がつないだ接続を、初めから「書く」として保存する
    starts_writable: z.literal(true).optional(),
    // つないだアカウントの会社を、ID token のどの値で見分けるか。あれば、チームの会社のドメインと照らし、合わなければ接続を保存しない
    company_claim: z.literal("hd").optional(),
    // 読むだけのときと、書くときに相手へ求める権限
    scopes: z.strictObject({ read: z.array(text), write: z.array(text) }),
    tools: uniqueTools(tool.extend({ server: text.optional(), rest: restCall.optional() })),
  })
  .refine(({ endpoints }) => endpoints.some(({ use }) => use === "authorize"), { message: "oauth の型は許可のページの URL を持つ" })
  .refine(({ company_claim, app, scopes }) => company_claim === undefined || (app === "team" && scopes.read.includes("openid") && scopes.write.includes("openid")), { message: "会社を見分ける種類は、チームのアプリを使い、ID token を受ける権限（openid）を求める" })
  .refine(({ app, endpoints }) => app !== "auto" || endpoints.some(({ use }) => use === "register"), { message: "自動の登録は、登録の URL を持つ" })
  .refine(({ endpoints, tools }) => tools.every(({ rest }) => (rest === undefined) === endpoints.some(({ use }) => use === "mcp")), { message: "道具は、MCP サーバーか REST API のどちらか一方で呼ぶ" })
  .refine(({ endpoints, tools }) => tools.every(({ rest, server }) => rest !== undefined || endpoints.filter((one) => one.use === "mcp" && one.server === server).length === 1), { message: "道具を送る MCP サーバーは、ちょうど 1 つにする" })
  .refine(({ tools }) => tools.every(({ access, rest }) => rest === undefined || access === "read"), { message: "REST API の道具は読むだけにする" });

// 本人のログインを預ける型。アプリの登録と token の URL を持たない
const loginConnector = z.strictObject({
  ...common,
  type: z.literal("login"),
  // サービスのオリジン。ブラウザーが開くのも、Cookie を預かるのも、ここだけ
  origin: z.url({ protocol: /^https$/ }).refine((url) => URL.parse(url)?.origin === url, { message: "origin は、パスの無いオリジン" }),
  // 道具の一覧を相手から読めないので、AI が読む説明（英語）と引数の形も宣言が持つ
  tools: uniqueTools(tool.extend({ description: text, input_schema: z.record(z.string(), z.unknown()) })),
});

const connector = z.discriminatedUnion("type", [oauthConnector, loginConnector]).refine(({ id, flag }) => flag === `connectors.${id}`, { message: "flag は connectors.<id>" });

export type Connector = z.infer<typeof connector>;
/** issuer と resource は、自分で足したコネクタが相手から見つけた、許可の発行元と token を使う相手。用意した種類は持たない */
export type OauthConnector = Extract<Connector, { readonly type: "oauth" }> & { readonly issuer?: string; readonly resource?: string };
export type LoginConnector = Extract<Connector, { readonly type: "login" }>;
export type ConnectorTool = z.infer<typeof tool>;
export type ConnectorRestCall = z.infer<typeof restCall>;

export const connectors = z.array(connector).refine((all) => isUnique(all.map(({ id }) => id)), { message: "id が重なる" });
export const CONNECTORS: readonly Connector[] = connectors.parse(data);

/** 使える種類。flags は本人に効く値で、全体のトグルか種類のトグルが On と分からなければ出さない */
export const connectorsOn = (flags: ReadonlyMap<string, boolean>): readonly Connector[] => (flags.get("connectors") === true ? CONNECTORS.filter(({ flag }) => flags.get(flag) === true) : []);

const CUSTOM_FLAG = "connectors.custom";
/** 自分で足したコネクタを使えるか。用意した種類と同じく、全体のトグルとの両方が On のとき */
export const customConnectorsOn = (flags: ReadonlyMap<string, boolean>): boolean => flags.get("connectors") === true && flags.get(CUSTOM_FLAG) === true;
export const isCustomConnector = ({ flag }: Pick<Connector, "flag">): boolean => flag === CUSTOM_FLAG;

type CustomDeclaration = NonNullable<ConnectorConnectionRow["custom"]>;
/** 自分で足したコネクタの接続か許可の途中を、用意した種類と同じ宣言の形にする。用意した種類なら null。送る先は、本人が入れた URL と、相手から見つけた許可の先だけで、名前には、本人が入れた URL のホストを出す */
export function customConnectorOf({ connector: id, custom }: { readonly connector: string; readonly custom?: (Omit<CustomDeclaration, "tools"> & Partial<Pick<CustomDeclaration, "tools">>) | undefined }): OauthConnector | null {
  if (custom === undefined) return null;
  const { url, tools = [], authorization } = custom;
  const same = (value: string) => ({ ja: value, en: value });
  return {
    id,
    name: same(new URL(url).hostname),
    use: { ja: "自分で追加・未審査", en: "Added by the user, not reviewed by nd-factory" },
    type: "oauth",
    app: "auto",
    endpoints: [
      { use: "mcp", url },
      ...(authorization === undefined ? [] : [{ use: "token" as const, url: authorization.token_url }]),
      ...(authorization?.revoke_url === undefined ? [] : [{ use: "revoke" as const, url: authorization.revoke_url }]),
    ],
    scopes: { read: [], write: [] },
    tools: tools.map(({ name, access }) => ({ name, access, label: same(name) })),
    flag: CUSTOM_FLAG,
    ...(authorization === undefined ? {} : { issuer: authorization.issuer }),
    ...(authorization?.resource === undefined ? {} : { resource: authorization.resource }),
  };
}

/** 人に見せる種類の名前。自分で足したコネクタは、つなぐ先のホスト。宣言から外した種類は ID のまま出す */
export function connectorNameOf(connection: Parameters<typeof customConnectorOf>[0]): Connector["name"] {
  const { connector } = connection;
  return (customConnectorOf(connection) ?? CONNECTORS.find(({ id }) => id === connector))?.name ?? { ja: connector, en: connector };
}

/** 宣言にある道具。無ければ null で、中継は一覧に出さず、送りもしない */
export const connectorToolOf = <T extends ConnectorTool>({ tools }: { readonly tools: readonly T[] }, name: string): T | null => tools.find((tool) => tool.name === name) ?? null;

/** 相手の許可のページが、許可の後に本人のブラウザーを戻すフロントの path。どの種類も同じで、相手に登録する戻り先（redirect_uri）になる */
export const CONNECTOR_RETURN_PATH = "/connectors/return";

/** セッションの gwscli の入口（apps/nd-runtime/session/gwscli.sh）が、中継に access token を求める path */
export const GWSCLI_TOKEN_PATH = "/commands/gwscli";

/** セッションの nd-connect --wait（apps/nd-runtime/session/nd-connect.sh）が、中継に認証の依頼の状態を聞く path の頭。後に依頼の ID が続く */
export const AUTH_WAIT_PATH = "/auth-requests/";

/** サーバーから送ってよい、宣言にある URL か。問い合わせの文字列・認証の欄・断片が付いたものも、宣言と違う URL として断る */
export function isConnectorEndpoint({ endpoints }: Pick<OauthConnector, "endpoints">, url: string): boolean {
  const href = URL.parse(url)?.href;
  return href !== undefined && endpoints.some((endpoint) => endpoint.use !== "authorize" && new URL(endpoint.url).href === href);
}
