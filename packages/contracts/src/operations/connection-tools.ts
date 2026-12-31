import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { sha256Hex } from "../rows/common.ts";
import { connectorStoredTool } from "../rows/connectors.ts";
import { version } from "./fields.ts";
import { missionClosed, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, one, uuid } from "./samples.ts";

// F2: コネクタの道具を本人が見て認める操作（docs/nd-factory/connector-connections.md の「道具を認める操作」）。道具の説明は相手が書いた文なので、
// 読むのも認めるのも本人のログインだけに通し、委任にもミッションの証明にも見せない。
// 自分で足したコネクタには、フィーチャートグル connectors.custom が Off の間は 404 feature_disabled で断る
const { human, humanRead } = ownedBy("#3777");

const PERSON_ONLY = missionClosed("/me?item=plugins");
// 相手のサービスが答えない
const UNREACHABLE = { code: "connector_unreachable", status: 503, when: "always", ground: "wait" } as const;
// 相手の token が使えず、本人がつなぎ直すまで読めない
const REAUTH_REQUIRED = { code: "connection_reauth_required", status: 409, when: "always", ground: "identity", keepsAccess: true } as const;
// 認めた道具の説明と引数の形が、合わせて 1 つの接続に保存できる大きさを超える
const TOO_LARGE = { code: "connector_tools_too_large", status: 409, when: "always", ground: "capacity" } as const;

const { name, description } = connectorStoredTool.shape;
const target = { connection_id: idOf("cnn") };

const listedTool = z.strictObject({
  name,
  description,
  // 引数の形を JSON の文字列にしたもの。中の説明も AI が読むので、本人に見せる
  input_schema_json: z.string().min(2),
  // いま見せた名前・説明・引数の形の印。認めるときに送り返す
  digest: sha256Hex,
  // new はまだ認めていない、changed は認めた後に説明か引数の形が変わって止まっている
  status: z.enum(["new", "accepted", "changed"]),
  // 呼び出しごとの確認を省くか
  skip_confirmation: z.boolean(),
});
type ListedTool = z.infer<typeof listedTool>;

const SEARCH: ListedTool = { name: "search", description: "Search pages", input_schema_json: JSON.stringify({ type: "object" }), digest: "a".repeat(64), status: "new", skip_confirmation: false };
const CONNECTION = `cnn_${uuid(0xfb01)}` as const;

export const CONNECTION_TOOLS_HIDDEN_FROM_DELEGATION = ["connection_tools.list"] as const;

export const CONNECTION_TOOL_OPERATIONS = [
  // 呼ぶたびに相手から読む。保存した一覧は変えない
  humanRead("connection_tools.list", ["F2"], "connections.list", PERSON_ONLY, {
    item: z.strictObject({ ...target, ...pageItem }),
    result: okList(listedTool),
    rowId: "name",
    reasons: [FEATURE_DISABLED, UNREACHABLE, REAUTH_REQUIRED],
    examples: { normal: [list([SEARCH])], edge: [list([{ ...SEARCH, status: "changed", skip_confirmation: true }]), list([])] },
  }),
  // 指した道具だけを認める。相手から読み直し、digest が見せたものと違えば、1 つも認めずに 409 state_mismatch にする。
  // skip_confirmation は自分で足したコネクタだけが選べ、省けば、呼び出しごとに確認する。認め直すたびに選び直す
  human("connection_tools.accept", ["F2"], "connections.list", { ...PERSON_ONLY, auditKeys: ["connection_id"] }, {
    item: z.strictObject({ ...target, tools: z.array(z.strictObject({ name, digest: sha256Hex, skip_confirmation: z.boolean().optional() })).min(1).max(100) }),
    sameTarget: ["connection_id"],
    result: okItem(z.strictObject({ ...target, version })),
    reasons: [FEATURE_DISABLED, UNREACHABLE, REAUTH_REQUIRED, TOO_LARGE],
    examples: { normal: [one({ connection_id: CONNECTION, version: 2 })], edge: [] },
  }),
] as const;
