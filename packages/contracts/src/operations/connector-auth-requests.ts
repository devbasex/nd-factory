import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { connectorAuthRequestRow } from "../rows/connectors.ts";
import { missionClosed, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, one, uuid } from "./samples.ts";
import { TEAM_A } from "./team-scope.ts";

// F2: コネクタの認証の依頼（docs/nd-factory/connector-auth-requests.md）。依頼は、認証が無いか切れた種類をセッションの AI が使おうとしたときに中継が作る。
// 読めるのも答えられるのも本人のログインだけ。使える種類も自分で足したコネクタも無ければ、どの操作も 404 feature_disabled で断る
const { read, human } = ownedBy("#4090");

const { request_id, connector, team_id, waiting, created_at } = connectorAuthRequestRow.shape;

const request = z.strictObject({
  request_id,
  connector,
  team_id,
  // つなぎ直す接続。まだつないでいなければ null
  connection_id: idOf("cnn").nullable(),
  // 自分で足したコネクタの、つなぐ先のホストの名前。用意した種類は、宣言の名前で見分けられるので null
  host: z.string().min(1).nullable(),
  // 待っている、動いているセッション
  waiting: waiting.min(1),
  created_at,
});
const REQUEST: z.infer<typeof request> = {
  request_id: `car_${uuid(0xfd01)}`,
  connector: "notion",
  team_id: TEAM_A,
  connection_id: null,
  host: null,
  waiting: [{ session_id: `ses_${uuid(0xe401)}`, asked_at: "2026-01-03T00:00:00.000Z" }],
  created_at: "2026-01-03T00:00:00.000Z",
};
const RECONNECT: z.infer<typeof request> = { ...REQUEST, connector: "custom_a1", connection_id: `cnn_${uuid(0xfb01)}`, host: "mcp.example.com" };

const target = { request_id };
const reasons = [FEATURE_DISABLED];

// どのセッションが何を使おうとしたかは、本人だけのもの。委任には在ることも見せない
export const CONNECTOR_AUTH_REQUESTS_HIDDEN_FROM_DELEGATION = ["connector_auth_requests.list", "connector_auth_requests.get"] as const;

export const CONNECTOR_AUTH_REQUEST_OPERATIONS = [
  // 今認証すれば進むものだけを返す。待つセッションがすべて終わったもの・チームが止めた種類のもの・席を外れたチームのものは返さない
  read("connector_auth_requests.list", ["F2"], {
    item: z.strictObject(pageItem),
    result: okList(request),
    rowId: "request_id",
    reasons,
    examples: { normal: [list([REQUEST])], edge: [list([])] },
  }),
  read("connector_auth_requests.get", ["F2"], {
    item: z.strictObject(target),
    result: okItem(request),
    targetId: "request_id",
    reasons,
    examples: { normal: [one(REQUEST)], edge: [one(RECONNECT)] },
  }),
  // 「今回は認証しない」。同じ依頼にもう一度送っても変わらない。認証が済んだ依頼と、作り直された前の依頼は 404
  human("connector_auth_requests.decline", ["F2"], "connector_auth_requests.list", missionClosed("/approvals"), {
    item: z.strictObject(target),
    sameTarget: ["request_id"],
    result: okItem(z.strictObject(target)),
    reasons,
    examples: { normal: [one({ request_id: REQUEST.request_id })], edge: [] },
  }),
] as const;
