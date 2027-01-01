import type { Logger } from "@nd-factory/core/log";
import type { CloudSigner } from "../cloud-oidc/tokens.ts";
import type { Operate } from "../operate.ts";
import type { GithubApp } from "../projects/github-app.ts";
import type { FeatureFlags } from "../saas/flags.ts";
import type { PrivateRepositoryCheck } from "../secrets/delivery.ts";
import type { SecretDecryptor } from "../secrets/encrypt.ts";
import type { HeldRegister, SecretEntryCheck, TransferCheck, TransferRegister } from "../secrets/index.ts";
import type { EditorAccess } from "./editors.ts";
import type { ImageStore } from "./input-images.ts";
import type { CarryAccess } from "./session-carries.ts";
import type { ConnectionApi } from "./wake.ts";

export type LocalDeps = {
  // フィーチャートグルの評価。無ければ、どのトグルも Off とみなす
  readonly flags?: Pick<FeatureFlags, "isOn">;
  // 今の stable が読めるデータの形の番号の上限（stableReadsTo）。無ければ、stable はどの新しい形も読めないとみなす
  readonly stableReads?: number;
  // 読み出しのログ（件数と大きさだけを出す。本文は出さない）。無ければ出さない
  readonly log?: Logger;
  // WebSocket の接続への通知（wake）の送り手。無ければ起こさない
  readonly connections?: ConnectionApi;
  // リポジトリが非公開か。無ければ公開とみなす
  readonly isPrivateRepository?: PrivateRepositoryCheck;
  // シークレットの値を復号する。無ければ渡さない
  readonly decrypt?: SecretDecryptor;
  // PC から転送で確定した値を、確定した本人として登録する（secrets の createTransferRegister）。無ければ、値を受けたときに投げる
  readonly registerTransferred?: TransferRegister;
  // 本人が確定した、預けた値を登録する（secrets の createHeldRegister）。無ければ、値を受けたときに投げる
  readonly registerHeld?: HeldRegister;
  // 確定を待たない転送の候補を、値を読む前に登録と同じ判定に通す（secrets の createTransferCheck）。無ければ、その転送を受けるときに投げる
  readonly checkTransfer?: TransferCheck;
  // シークレットの入力のカードの案を、登録と同じ判定に通す（secrets の createSecretEntryCheck）。無ければ、その案を受けるときに投げる
  readonly checkSecretEntry?: SecretEntryCheck;
  // 設定の案から、フロントがふだん呼ぶ操作を呼ぶ（operate.ts）。無ければ、案を受けるか確定するときに投げる
  readonly operate?: Operate;
  // クラウドの 1 時間の証明の発行者と署名。設定のファイルに cloud_federation を書かない設置では無く、証明を出さない
  readonly cloudSigner?: CloudSigner;
  // 設定の控えを渡す前に、仕事のリポジトリが今も private かを確かめる GitHub App（I38）。名前を変えたリポジトリは、導入の一覧で今の名前を引く。無ければ、控えを渡さない
  readonly github?: Pick<GithubApp, "contents" | "installation"> | null;
  // 会話の文に添える画像の一時置き場。無ければ、画像を受けない
  readonly images?: ImageStore;
  // 再開用のコピーの置き場。無ければ、送り先も受け取り先も渡さない
  readonly carries?: CarryAccess;
  // セッションのエディターの中継（チケットの表と接続の管理）。無ければ、エディターを開けない
  readonly editors?: EditorAccess;
  // フロントのオリジン。手元の Chrome の署名を確かめる文に入る。無ければ、手元の Chrome へつなげない
  readonly webOrigin?: string | null;
  // コネクタの中継の関数の URL。証明に添えて渡す。無ければ、証明を出さない
  readonly connectorRelayUrl?: string | null;
};

// この入口が渡す依存を除いた、部品の形
export type WithoutDeps<F extends (deps: LocalDeps, ...rest: never[]) => unknown> = F extends (deps: LocalDeps, ...rest: infer Rest) => infer Answer ? (...rest: Rest) => Answer : never;
