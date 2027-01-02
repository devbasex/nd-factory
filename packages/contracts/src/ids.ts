import { z } from "zod";

// ID は <種類の頭>_<UUIDv7>（RFC 9562 の文字の形、小文字）。頭の集まりは docs/nd-factory/detail/contracts.md の「値の形」

// spr は、廃止したスプリントの ID（#632）。保存済みの承認・通知・操作の記録を読むために残す。lane は、その行が使う
// nsc は ndf設定の変更の ID（#752）。thm はテーマの ID で、行を持たず、仕事のリポジトリの theme.md に書く（docs/nd-factory/detail/work-repository.md）
// doc は共有文書の ID で、行を持たず、共有文書の置き場のフォルダの名前になる（docs/nd-factory/shared-documents.md の「置き場」）
// clt は、クラウドへ渡す 1 時間の証明の ID（jti）。行を持たず、操作の記録だけが持つ
// edt は、セッションのエディター 1 つ（2 つの接続チケットと、中継で結んだ 2 つの接続）の ID。チケットの表の行が持つ（docs/nd-factory/detail/session-editor.md の「接続チケット」）
// scn は、PC の認証情報の候補を探す依頼 1 回の ID（docs/nd-factory/secret-transfer.md の「操作と行」）
// stf は、PC の認証情報の転送の確定 1 回の ID（docs/nd-factory/secret-transfer.md の「値の届け方」）
// spl は、設定の案 1 つの ID（docs/nd-factory/detail/setting-plans.md の「設定の案」）
// sck は、シークレットの接続の確認の依頼 1 回の ID（docs/nd-factory/mission-scenario-checks.md の「接続の確認」）
// img は、会話の文に添える画像の ID。手元の入力の行が持ち、画像の一時置き場のオブジェクトのキーになる（docs/nd-factory/detail/machine-messages.md の「会話の文に画像を添える」）
// lbr は、アカウントに登録した手元の Chrome 1 つの ID（docs/nd-factory/local-browser.md の「接続の保存」）
// bcn は、手元の Chrome への接続 1 つの ID。nd ランタイムが接続を頼んだときに作る（docs/nd-factory/local-browser.md の「nd ランタイムとの間の形」）
// cnn はコネクタの接続、cap はチームが登録したコネクタのアプリ、cnf はコネクタの書き込みの確認の ID（docs/nd-factory/connectors.md の「保管と更新」）
// car はコネクタの認証の依頼の ID（docs/nd-factory/connector-auth-requests.md）
// trm は、ターミナルパネルのターミナル 1 つの ID（docs/nd-factory/terminal-panel.md の「API の操作」）
// plg は、アカウントに入れたプラグインか Skill 1 つの選択の ID（docs/nd-factory/plugins.md の「保存するもの」）
// acg は、2 つ目から後のアカウントグループの ID（docs/nd-factory/work-teams.md の「保存する形と操作」）
// mfa は多要素認証の手段 1 つ、mfc はその登録か確認の問い 1 つの ID（docs/nd-factory/mfa.md の「保存する行」）
// dcf は、開発への移行の、渡してよい印 1 つの ID（issues/3476/design.md の「渡してよい印」）
// hld は、預けた値 1 つの ID。行を持たず、値は PC の中のメモリだけにある（issues/3877/design.md の「値を出さずに登録の案へ渡す」）
// cst は、クラウドの自動設定の準備 1 回の ID（docs/nd-factory/detail/secrets.md の「自動設定の操作と行」）
// scg は、確認なしで変えた設定 1 つの変更の記録の ID（issues/3877/design.md の「データ構造」）
export const ID_KINDS = ["usr", "team", "inv", "prj", "repo", "trf", "spr", "lane", "apr", "ntc", "dst", "dlg", "mch", "aud", "org", "msg", "inp", "ses", "aul", "sec", "thm", "doc", "nsc", "clt", "img", "edt", "scn", "stf", "spl", "lbr", "bcn", "sck", "cnn", "cap", "cnf", "car", "trm", "plg", "acg", "mfa", "mfc", "mfp", "dcf", "hld", "scg", "cst"] as const;

export type IdKind = (typeof ID_KINDS)[number];

// UUIDv7 の文字の形（版の数字が 7、変種が 8〜b）。token の形も同じ部分を組む
export const UUID_V7_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

// 種類ごとの ID の形。core の parseId はこれを呼ぶ
export function idOf(kind: IdKind): z.ZodString {
  return z.string().regex(new RegExp(`^${kind}_${UUID_V7_PATTERN}$`));
}
