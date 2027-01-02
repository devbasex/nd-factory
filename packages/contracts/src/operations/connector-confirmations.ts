import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { heldAccountGroupRef } from "../rows/account-groups.ts";
import { connectorConfirmationRow } from "../rows/connectors.ts";
import { at } from "./fields.ts";
import { missionClosed, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, one, uuid } from "./samples.ts";
import { TEAM_A } from "./team-scope.ts";

// F2: コネクタの書き込みの確認（docs/nd-factory/connectors.md の「書き込みの確認」）。確認は、セッションの AI が書く道具を呼んだときに中継が作る。
// 読めるのも答えられるのも本人のログインだけ。トグルが Off の種類の確認は、無いものとする。使える種類も自分で足したコネクタも無ければ、どの操作も 404 feature_disabled で断る
const { read, human } = ownedBy("#2419");

const { connection_id, connector, session_id, tool, state } = connectorConfirmationRow.shape;

const listedRow = z.strictObject({
  confirmation_id: idOf("cnf"),
  connector,
  connection_id,
  // 書く先の接続のチーム。まだ決まっていないか、本人が席を外れたチームなら null
  team_id: idOf("team").nullable(),
  // 書く先の接続が、今入っているアカウントグループ。前の版のフロントだけが読む
  account_group: heldAccountGroupRef,
  // 頼んだセッション
  session_id,
  tool,
  // 自分で足したコネクタの、送る先のホストの名前。用意した種類は、宣言の名前で見分けられるので null
  host: z.string().min(1).nullable(),
  created_at: at,
  // 過ぎると、答えることも送ることもできない
  expires_at: at,
});
// arguments_json は、相手へ送る値を JSON の文字列にしたもの。形は道具ごとに違い、相手が決める
const detail = z.strictObject({ ...listedRow.shape, state, arguments_json: z.string().min(2) });
type Detail = z.infer<typeof detail>;

const LISTED: z.infer<typeof listedRow> = {
  confirmation_id: `cnf_${uuid(0xfc01)}`,
  connector: "notion",
  connection_id: `cnn_${uuid(0xfb01)}`,
  team_id: TEAM_A,
  account_group: "default",
  session_id: `ses_${uuid(0xe401)}`,
  tool: "notion-update-page",
  host: null,
  created_at: "2026-01-03T00:00:00.000Z",
  expires_at: "2026-01-03T00:10:00.000Z",
};
const DETAIL: Detail = { ...LISTED, state: "waiting", arguments_json: JSON.stringify({ page_id: "example-page", command: "replace_content", new_str: "acme の手順書を新しくした" }) };

const target = { confirmation_id: idOf("cnf") };
const reasons = [FEATURE_DISABLED];

// 渡す値はほかのセッションの AI が書いたもので、本人の文書の中身を含みうる。委任には在ることも見せない
export const CONNECTOR_CONFIRMATIONS_HIDDEN_FROM_DELEGATION = ["connector_confirmations.list", "connector_confirmations.get"] as const;

export const CONNECTOR_CONFIRMATION_OPERATIONS = [
  // 今答えれば進むものだけを返す。答えたもの・期限を過ぎたもの・接続の無くなったもの・接続を読むだけに戻したものは返さない
  read("connector_confirmations.list", ["F2"], {
    item: z.strictObject(pageItem),
    result: okList(listedRow),
    rowId: "confirmation_id",
    reasons,
    examples: { normal: [list([LISTED])], edge: [list([])] },
  }),
  read("connector_confirmations.get", ["F2"], {
    item: z.strictObject(target),
    result: okItem(detail),
    targetId: "confirmation_id",
    reasons,
    examples: { normal: [one(DETAIL)], edge: [one({ ...DETAIL, connector: "custom_a1", tool: "create_issue", host: "mcp.example.com", state: "approved", arguments_json: "{}" })] },
  }),
  // 同じ答えをもう一度送っても変わらない。違う答えと、期限を過ぎた後の答えは 409 state_mismatch。送るのは、この後に AI が確認の ID を渡したとき
  human("connector_confirmations.answer", ["F2"], "connector_confirmations.list", missionClosed("/approvals"), {
    item: z.strictObject({ ...target, answer: z.enum(["approve", "decline"]) }),
    sameTarget: ["confirmation_id"],
    result: okItem(z.strictObject({ ...target, state })),
    reasons,
    examples: { normal: [one({ confirmation_id: LISTED.confirmation_id, state: "approved" as const })], edge: [one({ confirmation_id: LISTED.confirmation_id, state: "declined" as const })] },
  }),
] as const;
