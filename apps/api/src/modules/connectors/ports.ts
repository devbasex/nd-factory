import type { ConnectorBrowserAnswer, ConnectorBrowserRequest } from "@nd-factory/contracts/connector-login";
import type { Connector } from "@nd-factory/contracts/connectors";
import type { FeatureFlagName } from "@nd-factory/contracts/feature-flags";
import type { AuditConnector } from "@nd-factory/contracts/rows/audit";
import type { ConnectorAppRow, ConnectorConfirmationRow, ConnectorConnectionRow, ConnectorLoginRow, ConnectorTurnRow, ConnectorValueRow } from "@nd-factory/contracts/rows/connectors";
import type { Clock } from "@nd-factory/core/clock";
import type { Logger } from "@nd-factory/core/log";
import type { ConnectorCipher } from "./cipher.ts";

// コネクタの中継（docs/nd-factory/connectors.md の「コネクタの中継」「保管と更新」）が外の資源を呼ぶための型。中身は起点が渡し、テストでは差し替える

type ConnectionRef = Pick<ConnectorConnectionRow, "holder_id" | "connection_id">;

/** 表 connectors の読み書き。読みはどれも強い整合で行う */
export type ConnectorStore = {
  connection(ref: ConnectionRef): Promise<ConnectorConnectionRow | null>;
  value(ref: ConnectionRef): Promise<ConnectorValueRow | null>;
  /** チームのアプリの登録と、その秘密の暗号文 */
  app(ref: Pick<ConnectorAppRow, "holder_id" | "connector">): Promise<ConnectorAppRow | null>;
  appSecret(ref: Pick<ConnectorAppRow, "holder_id" | "app_id">): Promise<ConnectorValueRow | null>;
  /** ログインの型の接続が持つ、サービスの Cookie の暗号文 */
  login(ref: ConnectionRef): Promise<ConnectorLoginRow | null>;
  /** ログインを使う順番を取る。ほかの呼び出しの切れていない印があれば null */
  takeTurn(ref: Pick<ConnectorTurnRow, "holder_id" | "connector">, nowMs: number, lifetimeMs: number): Promise<ConnectorTurnRow | null>;
  /** 取った順番を返す。印が切れて、ほかの呼び出しが取っていれば、何もしない */
  releaseTurn(turn: ConnectorTurnRow): Promise<void>;
  confirmation(ref: Pick<ConnectorConfirmationRow, "holder_id" | "confirmation_id">): Promise<ConnectorConfirmationRow | null>;
  /** 書き込みの確認を足す。書けなければ投げる */
  addConfirmation(row: Omit<ConnectorConfirmationRow, "schema_version" | "incarnation">): Promise<void>;
  // 読んだ行（read）から version と incarnation が変わっていないときだけ next に置き換え、書いた行を返す。変わっていれば null。
  // 書く version と incarnation は read から決め、next の値は使わない
  replaceConnection(read: ConnectorConnectionRow, next: ConnectorConnectionRow): Promise<ConnectorConnectionRow | null>;
  replaceValue(read: ConnectorValueRow, next: ConnectorValueRow): Promise<ConnectorValueRow | null>;
  replaceLogin(read: ConnectorLoginRow, next: ConnectorLoginRow): Promise<ConnectorLoginRow | null>;
  replaceConfirmation(read: ConnectorConfirmationRow, next: ConnectorConfirmationRow): Promise<ConnectorConfirmationRow | null>;
};

/** 呼び出した人が使ってよい種類 1 つ。connection が null ならまだつないでいない。stopped はチームが止めている、turnedOff は本人が無効にしている。
 * noTeam は、セッションのチームが使えないので、どの種類も使えない（none はミッションで選んでいない、changed は始めた後に変わった）。
 * access は、本人が選んだ範囲とチームの上限の狭い方。write は読むことも含み、使えない種類では read にする */
export type ConnectorGrant = { readonly connector: Connector; readonly connection: ConnectorConnectionRow | null; readonly access: ConnectorConnectionRow["access"]; readonly stopped: boolean; readonly turnedOff?: boolean; readonly noTeam?: "none" | "changed" };

/** 通した呼び出し。grants は種類ごとに 1 つまで。teamId はセッションがコネクタに使うチームで、使えるチームが無ければ null。
 * isOpen は、プロジェクトが公開のリポジトリを含むか（GitHub に問い合わせるので、要るときだけ呼ぶ） */
export type Admission = { readonly userId: string; readonly sessionId: string; readonly projectId: string; readonly teamId: string | null; readonly isOpen: () => Promise<boolean>; readonly grants: readonly ConnectorGrant[] };

/** 本人が認証しても使えるようにならない理由。open_project は、つないだ後に本人がプロジェクトも選ぶまで使えない */
export type AuthBlock = "stopped_by_team" | "domain_missing" | "app_missing" | "open_project";
/** 認証を本人に頼んだ結果。declined は、本人がこのセッションに「今回は認証しない」と答えている */
export type AuthAsk = { readonly kind: "requested"; readonly requestId: string } | { readonly kind: "declined" } | { readonly kind: "blocked"; readonly block: AuthBlock };

/** 道具の呼び出し 1 回の記録。渡した値と返った中身は持たない */
export type ConnectorCallRecord = {
  readonly at: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly projectId: string;
  // 使ってよい種類と、宣言にある道具だけを書く。AI の書いた、ほかの文字列は写さず null にする
  readonly connector: string | null;
  readonly tool: string | null;
  // done は相手が答えた、tool_error は相手の道具が失敗を返した、waiting は送らずに本人の確認を待たせた、refused は相手へ送らずに断った、failed は相手か中継の失敗
  readonly outcome: AuditConnector["outcome"];
  // 相手が答えた呼び出しだけが持つ、種類のトグルの名前。操作の記録の feature に写し、機能の使われ方を数える（docs/nd-factory/feature-usage.md）
  readonly feature: FeatureFlagName | null;
};

/** ログインの型の道具を、ブラウザーで決めた手順として 1 回動かす口。答えが無いか読めなければ投げる */
export type ConnectorBrowser = (request: ConnectorBrowserRequest) => Promise<ConnectorBrowserAnswer>;

export type ConnectorRelayDeps = {
  // 証明を確かめ、呼び出しのたびに今の状態を読む。通さなければ null（401）
  readonly admit: (proof: string) => Promise<Admission | null>;
  // 認証の無いか切れた種類について、認証の依頼を作るか、今ある依頼に加える。書けなければ投げる
  readonly askForAuth: (admission: Admission, grant: ConnectorGrant) => Promise<AuthAsk>;
  readonly store: ConnectorStore;
  readonly cipher: ConnectorCipher;
  // 書けなければ投げる。中継は、相手の中身も例外の文も返さない
  readonly record: (call: ConnectorCallRecord) => Promise<void>;
  // つなぐ・つなぎ直す・変わった説明を見るページ（アカウントの「プラグイン」）の URL
  readonly settingsUrl: string;
  readonly clock: Clock;
  readonly log: Logger;
  // 相手への送信。既定は横断の部品の fetchStream
  readonly fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
  // 自分で足したコネクタの相手への送信。道具の呼び出しも、許可・token・取り消しのやり取りも通る。既定は、内側のネットワークへ送らない守りつきの fetch（横断の部品の public-fetch）
  readonly customFetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
  // 無ければ、ログインの型は使えないと答える
  readonly browser?: ConnectorBrowser | undefined;
  // ほかの呼び出しの更新か順番を待つ間。既定は setTimeout
  readonly wait?: (ms: number) => Promise<unknown>;
};
