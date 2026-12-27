import type { I18n } from "../i18n/context.ts";
import type { Clock } from "@nd-factory/core/clock";
import type { ApiSender } from "../offline/api-transport.ts";
import type { Connectivity } from "../offline/connectivity.ts";
import type { Locale } from "../i18n/locales.ts";
import type { LinkLogin, UnlinkCurrent } from "../screens/me.tsx";
import type { CATALOG } from "../ui/catalog.ts";
import type { AppUpdate } from "../sw/update.ts";
import type { ApiSource, BootState } from "./boot.ts";
import type { DEVICE_PARTS } from "./device.ts";
import type { DeviceView } from "./device-view.ts";
import type { ScreenAuth, ScreenIo } from "./operations.ts";

export type AppDeps = {
  i18n: I18n;
  connectivity: Connectivity;
  // 起動が返した API の出所から、フロントを開いたセッションで照合する送信の口を作る。枠のバッジの数もこの口で読む
  sender: (api: ApiSource) => ApiSender;
  reload: () => void;
  // 共通の部品の一覧。機能のページ（#28）がまだ使わない部品も、起動の組み立てから届くようにする
  components: typeof CATALOG;
  // 端末のデータの部品
  device: typeof DEVICE_PARTS;
  // 起動が返した API の出所のセッションの、端末のデータを開く入口。開けなければ投げる
  offlineData?: { open: (api: ApiSource) => Promise<DeviceView> };
  // フロントの読み書きが使う認証の扱い。無ければ起動が返した API の出所のセッションで照合する
  screenAuth?: (state: ReadyState) => ScreenAuth;
  // フロントの時計。無ければ端末の時計
  clock?: Clock;
  // R14 の利用者の表示の出所。read はルートごとのクライアントで users.get を読む（ダミー）。無ければ起動が読んだ users.get の結果（本番）
  selfFrom?: "read";
  // R14 のサインインの手段をつなぐ流れと、今のログインの連携の解除の入口（ダミー）。無ければページは出さない
  linkLogin?: LinkLogin;
  unlinkCurrent?: UnlinkCurrent;
  // 本番のつなぐ入口を、起動が返した API の出所から作る。returned は起動が受けた連携の戻りの検索の値
  linkLoginOf?: (api: ApiSource, returned?: string) => LinkLogin;
  // ほかのタブがサインアウトを始めたら呼ぶ。返す関数で止める。無ければ（ダミー）見ない
  signedOut?: { watch: (onSignedOut: () => void) => () => void };
  // アカウントの設定の言語を端末に残す口（条件 81）。無ければ（ダミー）残さない
  saveLocale?: (locale: Locale) => void;
  // API が出した期限付きの送り先へ、ファイルを直に送る。無ければ（ダミー）送れない
  postForm?: ScreenIo["postForm"];
  download?: ScreenIo["download"];
  // 新しい版への切り替え。本番の配信でだけ渡す
  appUpdate?: AppUpdate;
};

export type ReadyState = Extract<BootState, { kind: "ready" }>;
