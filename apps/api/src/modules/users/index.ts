import type { CognitoAdmin } from "@nd-factory/core/auth";
import type { Clock } from "@nd-factory/core/clock";
import type { Logger } from "@nd-factory/core/log";
import type { IdpNames } from "./readers.ts";

// 利用者のモジュール。ハンドラーが共有する依存と設定の型を置く。7 操作を組む createUserHandlers は、操作のハンドラーがそろう単位が足す

// api-fn.ts が環境変数から 1 回組む設定（環境変数の名前と値の形は詳細設計「内部のデータと定数」）
export type UserModuleConfig = {
  readonly appClientId: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly webOrigin: string;
  // Cognito での IdP の名前（IDP_NAMES）
  readonly idpNames: IdpNames;
  // 連携を有効にする IdP（ENABLED_IDPS）。1 つ以上
  readonly enabledIdps: readonly ("google" | "github")[];
  // 認可の URL の prompt の値。付けないときは null
  readonly loginPrompt: string | null;
};

// log は結果の種類だけを info で出す（token・sub・メールアドレス・IdP の主体は出さない）。api-fn.ts の配線が渡す
export type UserModuleDeps = { readonly cognito: CognitoAdmin; readonly clock: Clock; readonly config: UserModuleConfig; readonly log?: Logger };
