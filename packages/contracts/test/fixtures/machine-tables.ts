import type { TablePurpose } from "../../src/tables.ts";

// マシンの API の関数が触ってよいテーブルと操作（#939）。infra のテストがスタックの権限と同じことを確かめ、
// apps/api のテストがこの外を触ると拒む Db（packages/core/test/fakes/granted-db.ts）を使う。QueryIndex は索引を引くこと

type TableAction = "GetItem" | "BatchGetItem" | "Query" | "QueryIndex" | "PutItem" | "UpdateItem" | "DeleteItem" | "ConditionCheckItem" | "Scan";
export type TableGrants = Readonly<Partial<Record<TablePurpose, readonly TableAction[]>>>;

const READ_WRITE: readonly TableAction[] = ["GetItem", "BatchGetItem", "Query", "PutItem", "UpdateItem", "DeleteItem", "ConditionCheckItem"];

export const MACHINE_API_GRANTS: TableGrants = {
  local: [...READ_WRITE, "QueryIndex"],
  decisions: [...READ_WRITE, "QueryIndex"],
  audit: ["PutItem"],
  // 引くのは、設定の控えに書く通知の受け取り方（#2119）
  notices: ["PutItem", "Query"],
  // teams の ConditionCheckItem と projects の PutItem は、確認なしで変えられる設定を書くときの、本人がチームの持ち主のままであることの照らしと、行の置き換え（#3977）
  teams: ["GetItem", "Query", "QueryIndex", "ConditionCheckItem"],
  projects: ["GetItem", "Query", "QueryIndex", "PutItem", "UpdateItem", "ConditionCheckItem"],
  secrets: ["GetItem", "Query"],
  // 始める指示に載せる持ち主の対話の言語（#1265）と、ハートビートの応答に載せる、入れたプラグインの選択（#2961）。
  // PutItem は、マシンの行を分けた形へ移す前に、利用者の行のデータの形の番号を上げる（#3663）
  users: ["GetItem", "Query", "PutItem"],
  // ハートビートの応答に載せる、持ち主に効くフィーチャートグル（#1750）
  saas: ["Query"],
  // コネクタの証明の発行（#2537）
  connectors: ["PutItem"],
};

// コネクタの中継の関数（connector-fn。#2572）が触ってよいテーブルと操作。証明の確かめ・token の更新・操作の記録と、残せない接続の削除に使う
export const CONNECTOR_FN_GRANTS: TableGrants = {
  connectors: ["GetItem", "Query", "PutItem", "DeleteItem", "Scan"],
  users: ["GetItem"],
  // 索引は、前からの接続をチームに入れるために、本人の席を引く（#4198）
  teams: ["GetItem", "QueryIndex"],
  projects: ["GetItem", "Query"],
  // Query は、認証の依頼に待つセッションが残っているかを確かめるため（#4297）
  local: ["GetItem", "Query"],
  saas: ["Query"],
  audit: ["PutItem"],
  // 認証の依頼ができたことの通知（#4297）
  notices: ["PutItem"],
};

// WebSocket の関数（machine-socket-fn）が触ってよいテーブルと操作。users は、書く形を選ぶための、利用者の行の読みと番号の置き換え（#3663）
export const MACHINE_SOCKET_GRANTS: TableGrants = {
  local: [...READ_WRITE, "QueryIndex"],
  audit: ["PutItem"],
  users: ["GetItem", "PutItem"],
};

// PC から転送の値を受ける関数（secret-intake-fn。#1505）が触ってよいテーブルと操作。マシンの要求の照合（表 local と記録）と、
// 確定した本人として登録するための席・プロジェクトの読み出しと照らし、表 secrets の書き込みだけ。復号の権限は KMS の側で持たない
export const SECRET_INTAKE_GRANTS: TableGrants = {
  // 預けた値の登録の結果を知らせる会話を、索引で引く（#3976）
  local: [...READ_WRITE, "QueryIndex"],
  audit: ["PutItem"],
  teams: ["GetItem", "Query", "QueryIndex", "ConditionCheckItem"],
  projects: ["GetItem", "Query", "QueryIndex", "ConditionCheckItem"],
  secrets: ["GetItem", "Query", "PutItem", "UpdateItem", "ConditionCheckItem"],
  // 確定した本人が、アカウントグループを分けているか（#3253）と、登録の間にグループが消えていないことの条件（行の版を進める。#3326）
  users: ["GetItem", "PutItem"],
};

// 登録済みのシークレットの値を返す関数（secret-view-fn。#4175）が触ってよいテーブルと操作。サインイン・追加認証・席と割り当て・トグル・手元の Chrome の接続を読み、
// 確認の期限の延長・見た回数の行・操作の記録だけを書く。表 secrets は 1 行の読み取りだけ
export const SECRET_VIEW_GRANTS: TableGrants = {
  users: ["GetItem", "Query", "PutItem", "UpdateItem", "ConditionCheckItem"],
  teams: ["GetItem", "QueryIndex", "ConditionCheckItem"],
  projects: ["GetItem", "QueryIndex", "ConditionCheckItem"],
  local: ["GetItem", "Query"],
  saas: ["GetItem", "Query"],
  secrets: ["GetItem"],
  audit: ["PutItem"],
};

// api-fn が表 connectors に触ってよい操作。接続の操作（#3319）と、アカウントグループを消す前の確かめに使う
export const API_FN_CONNECTOR_GRANTS = ["GetItem", "Query", "PutItem", "DeleteItem"] as const satisfies TableGrants["connectors"];
