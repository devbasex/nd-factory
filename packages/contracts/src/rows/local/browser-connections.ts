import { z } from "zod";
import { browserChallenge, browserDisconnectReason } from "../../browser-extension.ts";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey } from "../common.ts";
import { askedBrowserOrigins, localBrowserOrigins } from "../users.ts";

// 手元の Chrome への接続の行（docs/nd-factory/detail/browser-connections.md）

/** セッションの AI がカードに出す目的 */
export const BROWSER_PURPOSE_MAX = 200;
export const browserPurpose = z.string().trim().min(1).max(BROWSER_PURPOSE_MAX);

/** requested は AI が頼んだ、open は本人がつないだ、closed は切れたか断った */
const browserConnectionState = z.enum(["requested", "open", "closed"]);

/**
 * 切れた理由。拡張機能とフロントが知らせる理由のほかは、API が切った理由。lost は中継の接続が切れた、
 * unreachable は nd ランタイムが受け取らなかった、replaced は同じ接続をつなぎ直した、session は停止か削除、team は使用するチームから外れたか席を失った、
 * sign_out はサインアウトかログインの連携の解除、machine はマシンの登録の解除、browser は Chrome の登録の削除、developer は開発者モードでなくなった。
 * idle（15 分の操作なし）と max_duration（8 時間）は前の版だけが書いた。残った行が期限で消えるまで読めるようにする
 */
export const browserEndReason = z.enum([...browserDisconnectReason.options, "idle", "max_duration", "lost", "unreachable", "replaced", "session", "team", "sign_out", "machine", "browser", "developer"]);
export type BrowserEndReason = z.infer<typeof browserEndReason>;

// 接続 1 つ（MACHINE#<マシン> / BROWSER#<接続の ID>）。上書き。チケットと中継の接続の ID は、エディターと同じチケットの表だけが持つ。
// 開いた URL・タブの題・CDP の命令・ページの中身は持たない
export const browserConnectionRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  connection_id: idOf("bcn"),
  session_id: idOf("ses"),
  team_id: idOf("team"),
  user_id: idOf("usr"),
  purpose: browserPurpose,
  // AI が開くと言ったオリジン。本人に見せるだけで、挙げなければ空
  origins: localBrowserOrigins,
  // origins を上限で切って外したオリジン。残りの数を数えるためだけに持ち、もう一度頼まれて origins に戻ったものは除く。外したものが無い行と、前の版が書いた行には無い
  dropped_origins: askedBrowserOrigins.optional(),
  state: browserConnectionState,
  // 拡張機能が署名する 1 回だけの値。つなぐたびに替える
  challenge: browserChallenge,
  // 最後につないだもの。まだつないでいなければ null。切れた後も残し、途切れただけのつなぎ直しで opened_at を引き継ぐ
  link: z
    .strictObject({
      // チケットの表で両端を結ぶ ID。つなぐたびに替える
      editor_id: idOf("edt"),
      local_browser_id: idOf("lbr"),
      // つないだ人のサインイン。ミッションの証明でつないだものには無い
      cognito_sub: z.string().min(1).optional(),
      login_session_id: z.string().min(1).optional(),
      runtime_ticket: z.enum(["pending", "issued"]),
      // 初めにつないだ時刻。途切れただけのつなぎ直しでは変えない
      opened_at: utcDateTime,
      // 今のチケットを出した時刻
      linked_at: utcDateTime,
    })
    .nullable(),
  end_reason: browserEndReason.nullable(),
  // 最後につないだか延ばしたときに、開発者モードだったか（docs/nd-factory/local-browser.md の「開発者モード」）。無い行は、開発者モードではない
  developer_mode: z.boolean().optional(),
  // このつながりで、開発者モードの承認の決まりを会話へ送ったか。無い行は、まだ送っていない
  developer_rule_told: z.boolean().optional(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type BrowserConnectionRow = z.infer<typeof browserConnectionRow>;
export const BROWSER_CONNECTION_PREFIX = "BROWSER#";
export const browserConnectionKey = (row: Pick<BrowserConnectionRow, "machine_id" | "connection_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${BROWSER_CONNECTION_PREFIX}${row.connection_id}` });
export const browserConnectionCodec = rowCodec({ latest: { version: 1, schema: browserConnectionRow }, writeVersion: 1, keyOf: browserConnectionKey });
