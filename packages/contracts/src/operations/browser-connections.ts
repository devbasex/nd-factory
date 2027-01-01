import { z } from "zod";
import { browserChallenge, browserDisconnectReason, browserSignature } from "../browser-extension.ts";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { restCount } from "../rows/common.ts";
import { sessionName } from "../rows/local.ts";
import { browserConnectionRow } from "../rows/local/browser-connections.ts";
import { at } from "./fields.ts";
import { TEAM_NOT_ENABLED } from "./machines.ts";
import { missionClosed, ownedBy } from "./marks.ts";
import { list, MACHINE, one, uuid } from "./samples.ts";
import { SESSION_PAUSED } from "./session-containers.ts";

// F30: セッションの AI が頼んだ、手元の Chrome への接続（docs/nd-factory/detail/browser-connections.md）。頼むのは nd ランタイム（machine.browser_connections.create）で、
// 見えるのも、つなぐ・延ばす・切るのも、マシンの持ち主本人のログインだけ。フィーチャートグル local_browser が Off の間は、どの操作も 404 feature_disabled で断る
const { read, human } = ownedBy("#2261");

const TARGET = { machine_id: idOf("mch"), session_id: idOf("ses") };
const CONNECTION = { ...TARGET, connection_id: idOf("bcn") };
const AUDIT = { auditKeys: ["machine_id", "session_id", "connection_id", "local_browser_id"] };
const reasons = [FEATURE_DISABLED];
const NOT_REGISTERED = { code: "local_browser_not_registered", status: 409, when: "always", ground: "wait" } as const;
const CLOSED = { code: "browser_connection_closed", status: 409, when: "always", ground: "corruption" } as const;

const connection = z.strictObject({
  ...browserConnectionRow.pick({ machine_id: true, session_id: true, connection_id: true, purpose: true, origins: true, state: true, challenge: true, end_reason: true, created_at: true, updated_at: true }).shape,
  // origins を上限で切って載せなかった残りの数。切っていないときと、前の版の API の応答には無い
  origins_remaining: restCount,
  // 最後につないだ Chrome と、初めにつないだ時刻（途切れただけのつなぎ直しでは変えない）。まだつないでいなければ null
  local_browser_id: idOf("lbr").nullable(),
  opened_at: at.nullable(),
  // 開発者モードの接続か。つなぐ前の頼みなら、今つなぐと開発者モードになるか
  developer_mode: z.boolean(),
});
type Connection = z.infer<typeof connection>;

const ID = `bcn_${uuid(0xbc01)}`;
const SESSION = `ses_${uuid(0xe401)}`;
const BROWSER = `lbr_${uuid(0xf801)}`;
const connectionOf = (over: Partial<Connection>): Connection => ({
  machine_id: MACHINE,
  session_id: SESSION,
  connection_id: ID,
  purpose: "検証環境のログインの後の表示を確かめる",
  origins: ["https://staging.example.com"],
  state: "requested",
  challenge: "EXAMPLE-challenge-EXAMPLE-challenge-EXAMPLE",
  end_reason: null,
  created_at: "2026-01-03T00:00:00.000Z",
  updated_at: "2026-01-03T00:00:00.000Z",
  local_browser_id: null,
  opened_at: null,
  developer_mode: false,
  ...over,
});
const OPENED = { local_browser_id: BROWSER, opened_at: "2026-01-03T00:01:00.000Z" };

// どの接続も、委任には在ることも見せない（オリジンには社内のホスト名が入り得る）
export const BROWSER_CONNECTIONS_HIDDEN_FROM_DELEGATION = ["browser_connections.list", "browser_connections.get_session"] as const;

export const BROWSER_CONNECTION_OPERATIONS = [
  // セッション 1 つの接続（新しい順）。カードに出す
  read("browser_connections.list", ["F30"], {
    item: z.strictObject(TARGET),
    result: okList(connection),
    rowId: "connection_id",
    reasons,
    examples: { normal: [list([connectionOf({})])], edge: [list([connectionOf({ ...OPENED, state: "open", developer_mode: true })]), list([connectionOf({ ...OPENED, state: "closed", end_reason: "finished" })]), list([])] },
  }),
  // つなぐ相手のセッションの名前。会話と一覧を読み込まない、接続専用のページが使う。頼みがまだ無くても返す。
  // name は、名前を付ける前に作ったセッションに名前が付くまで null
  read("browser_connections.get_session", ["F30"], {
    item: z.strictObject(TARGET),
    result: okItem(z.strictObject({ session_id: idOf("ses"), name: sessionName.nullable() })),
    reasons,
    examples: { normal: [one({ session_id: SESSION, name: "ログインの改善" })], edge: [one({ session_id: SESSION, name: null })] },
  }),
  // つなぐ。challenge は一覧の値、signature はそれへの拡張機能の署名。ticket は 1 回だけ渡し、60 秒で切れる。冪等キーを持たない（応答のチケットを残さない）。
  // resume は、中継が途切れたか 1 本の上限が近いときの、フロントの自動のつなぎ直し。本人・AI・API が終わらせた接続なら browser_connection_closed で断る。
  // developer_mode は、開発者モードの接続か（docs/nd-factory/local-browser.md の「開発者モード」）。頼みの中身によらず、API が毎回判定する。
  // browser_challenge_used は使い終わった値、browser_signature_invalid は登録した鍵と合わない署名、local_browser_not_registered は登録していない Chrome
  human("browser_connections.open", ["F30"], "browser_connections.list", AUDIT, {
    item: z.strictObject({ ...CONNECTION, local_browser_id: idOf("lbr"), challenge: browserChallenge, signature: browserSignature, resume: z.literal(true).optional() }),
    sameTarget: ["connection_id"],
    result: okItem(
      z.strictObject({
        connection_id: idOf("bcn"),
        session_id: idOf("ses"),
        origins: browserConnectionRow.shape.origins,
        relay_url: z.url({ protocol: /^wss$/ }),
        ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
        ticket_expires_at: at,
        link_expires_at: at,
        developer_mode: z.boolean(),
      }),
    ),
    reasons: [
      ...reasons,
      SESSION_PAUSED,
      { code: "browser_relay_unavailable", status: 409, when: "always", ground: "off" },
      { code: "containers_unavailable", status: 409, when: "always", ground: "wait" },
      TEAM_NOT_ENABLED,
      { code: "repo_not_in_project", status: 409, when: "always", ground: "wait" },
      NOT_REGISTERED,
      { code: "browser_challenge_used", status: 409, when: "always", ground: "identity" },
      { code: "browser_signature_invalid", status: 409, when: "always", ground: "identity" },
      CLOSED,
    ],
    examples: {
      normal: [one({ connection_id: ID, session_id: SESSION, origins: ["https://staging.example.com"], relay_url: "wss://relay.example.com/acme-dev-ws", ticket: "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke", ticket_expires_at: "2026-01-03T00:02:00.000Z", link_expires_at: "2026-01-03T00:16:00.000Z", developer_mode: false })],
      edge: [],
    },
  }),
  // まだつながっていない頼みを、本人がほかの端末から、フロントを開いている登録済みの Chrome に渡す。つなぐのは、選ばれた Chrome の側（open）で、ここではつながない。
  // local_browser_not_open は、その Chrome がフロントを開いていないか、ほかの接続に使っているか、サイトの操作を許していない。
  // 選ぶと本人の「切断」の後でもつながるので、ミッションの証明には閉じる。本人が押すページは、動いていれば会話へ移る、準備の段階のパス
  human("browser_connections.choose", ["F30"], "browser_connections.list", { ...AUDIT, ...missionClosed("/m/{machine_id}/c/{session_id}/sessions/{session_id}") }, {
    item: z.strictObject({ ...CONNECTION, local_browser_id: idOf("lbr") }),
    sameTarget: ["connection_id"],
    result: okItem(z.strictObject({ connection_id: idOf("bcn"), local_browser_id: idOf("lbr") })),
    reasons: [...reasons, NOT_REGISTERED, { code: "local_browser_not_open", status: 409, when: "always", ground: "wait" }, CLOSED],
    examples: { normal: [one({ connection_id: ID, local_browser_id: BROWSER })], edge: [] },
  }),
  // 期限を今から 15 分へ延ばす。フロントは、つないでいる間、操作の有無によらず 5 分ごとに呼ぶ。開発者モードかどうかも、つなぐときと同じに判定し直す
  human("browser_connections.extend", ["F30"], "browser_connections.list", AUDIT, {
    item: z.strictObject(CONNECTION),
    sameTarget: ["connection_id"],
    result: okItem(z.strictObject({ connection_id: idOf("bcn"), link_expires_at: at, developer_mode: z.boolean() })),
    reasons: [...reasons, CLOSED],
    examples: { normal: [one({ connection_id: ID, link_expires_at: "2026-01-03T00:26:00.000Z", developer_mode: false })], edge: [] },
  }),
  // 切るか、頼みを断る。中継の両方の接続を切る。もう切れた接続も同じ結果を返し、途切れただけの接続なら、本人が終わらせた理由に書き替える
  human("browser_connections.close", ["F30"], "browser_connections.list", AUDIT, {
    item: z.strictObject({ ...CONNECTION, reason: browserDisconnectReason }),
    sameTarget: ["connection_id"],
    result: okItem(z.strictObject({ connection_id: idOf("bcn") })),
    reasons,
    examples: { normal: [one({ connection_id: ID })], edge: [] },
  }),
] as const;
