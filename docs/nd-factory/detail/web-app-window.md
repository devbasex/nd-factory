---
covers:
  - "apps/web/public/**"
  - "apps/web/src/app/app-window.ts"
---
# アプリとして開く

nd-factory は、ブラウザーのタブでも [アプリの窓](../glossary.md) でも使える。Chrome と Edge は manifest（`public/manifest.webmanifest`）を読み、アドレスバーに「インストール」を出し、インストール済みなら「アプリで開く」を出す。専用のアプリを別に作らず、同じフロント・同じ URL・同じ保存のまま窓だけを変える（Value 3・Value 13）。

## インストールの条件

Chrome がインストールできると判じる条件と、nd-factory の値は次のとおり。Service Worker の `fetch` の処理は、今の Chrome では条件に入らない（nd-factory は [つながらないときのフロント](web-data.md) のために持つ）。

| 条件 | nd-factory |
| --- | --- |
| HTTPS で配る（`localhost` は例外） | CloudFront の HTTPS |
| `name` か `short_name` がある | どちらもある |
| 144 px 以上のアイコンに `sizes` があり、`purpose` に `any` を含む | SVG（`sizes: any`）と、192 px・512 px の PNG |
| `start_url` があり、`display` が `standalone` などの窓の表示 | `/`・`standalone` |
| `prefer_related_applications` が `true` でない | 書かない |

判定の外でも、次を足している。

- **`id` を `start_url` と同じ `/` に固める**: 書かないと `start_url` が id になり、後で `start_url` を変えるとインストール済みのアプリが別のアプリになる
- **512 px の maskable の PNG**: Android はホーム画面のアイコンを丸や角丸に切る。印は中心から 40% の安全な範囲に収まる。iOS はアイコンを manifest でなく `apple-touch-icon` から取るので、192 px の PNG を指す
- **`description`・`theme_color`・`background_color`**: インストールの案内と、起動の間の画面の色

## 「アプリで開く」の仕組み

| 仕組み | 何をするか | 設定 |
| --- | --- | --- |
| アドレスバーの「アプリで開く」 | 範囲（`scope`）の URL をタブで開くと、デスクトップの Chrome と Edge が出す。押すとタブをアプリの窓へ移す | `scope: /` で全部のページが範囲に入る |
| `handle_links` | 範囲の中のリンクを、タブでなくアプリで開く希望。利用者がアプリの設定で切り替えられる | `preferred` |
| `launch_handler.client_mode` | アプリで開くとき、窓を新しく作るか、開いている窓を使うか | `navigate-existing`、知らないブラウザーは `auto` |
| `scope_extensions` | 別のオリジンを範囲に入れる | 使わない |

`navigate-existing` を選んだのは、`focus-existing` は窓を前に出すだけで URL への移動をフロントのコードに書く必要があり、`navigate-new` は通知やリンクのたびに窓が増えるからである。読み込み直しても、次の節のとおりページとサインインは戻る。`scope_extensions` を使わないのは、フロントが 1 つのオリジンで足りるからである。

## 窓を移しても引き継ぐもの

アプリの窓が受け取るのは URL だけである。それでも次が残る。

- **開いていたページ**: どのページも URL だけで開ける（[ページのルートと操作](web-routes.md)）。承認資料のパネルや会話も URL の値で開き直せる
- **サインイン・端末の写し・送る前の操作**: [端末のデータ](web-data.md) の IndexedDB にある。Chrome と Edge のアプリの窓は、インストールしたプロファイルのタブと IndexedDB・Cookie を共有する

アプリの窓は、e2e では Chromium の CDP（`PWA.install` と `PWA.launch`）で作れる（`apps/web/e2e/browser-connection.spec.ts`）。OS のアイコンや通知など、OS と結び付く所は実機で確かめる。

## アプリの窓からブラウザーのタブで開く

[PC の Chrome の接続専用のページ](browser-card.md#接続専用のページ) だけは、アプリの窓でなくブラウザーのタブで開く。`scope` が `/` なので、フロントの URL はどれもアプリの範囲に入り、ふつうのリンクではアプリの窓から出られない。`app/app-window.ts` の `openInBrowserTab` が、**空のタブ（`about:blank`）を開いてから、そのタブを目的の URL へ移す**。

| 開き方 | どこで開くか |
| --- | --- |
| `target="_blank"` と `rel="noopener"` | 別のアプリの窓。範囲の中の新しいタブは、アプリの窓へ渡される |
| `window.open(<URL>)` | 別のアプリの窓。`opener` を残しても、範囲の中の URL なら同じアプリの窓として開く |
| `window.open("about:blank")` の後に移す | ブラウザーのタブ。空のタブは範囲に入らず、開いた後の移動は新しいタブを作らないので渡されない |

- 渡されるのが新しいタブを作る移動だけであることは、[Chrome の公式の文書](https://developer.chrome.com/docs/capabilities/pwa-navigation-management) にある。アプリの窓から開いたときの行き先は [Chromium のコード](https://chromium.googlesource.com/chromium/src/+/main/chrome/browser/ui/web_applications/navigation_capturing_process.cc) で読み、3 つの開き方を Playwright の Chromium に入れたアプリで試した（2026-12-25）
- `manifest` は変えない。`handle_links` や `scope` を変えると、通知やほかのリンクをアプリで開けなくなる
- 開いたタブから元の窓を操作できないよう、移す前に `opener` を外す
- ほかのブラウザーや後の版で開けないことに備え、カードに「リンクをコピー」を必ず置く

## 端末とブラウザーの違い

| 端末とブラウザー | インストール | リンクと「アプリで開く」 | 保存 |
| --- | --- | --- | --- |
| デスクトップの Chrome・Edge | アドレスバーの「インストール」（Edge は「アプリを利用可能」） | 「アプリで開く」と `handle_links`・`launch_handler` が効く | タブと共有 |
| Android の Chrome | メニューの「アプリをインストール」。ホーム画面に入る | 範囲のリンクは OS がアプリへ渡す。`launch_handler` は確かめていない | Chrome と共有 |
| iOS・iPadOS の Safari | 共有の「ホーム画面に追加」だけ | リンクはアプリで開かない | Safari と分かれる。ホーム画面のアプリで 1 度サインインし直す |

通知（Web Push）は [承認と通知](decisions.md#通知先) のとおりで、アプリの窓でも同じ Service Worker が受ける。

## 足さないもの

- **`screenshots`**: インストールの案内が大きくなるが、フロントを変えるたびに撮り直す画像が増える。フロントの作り直しが済んでから足す
- **承認待ちの件数のバッジ**: 答えを待つものを前に出すのに合うが、件数を数え直す時機（通知の受信・一覧の読み出し）の設計が要る
- **`window-controls-overlay`**: タイトルバーの場所にヘッダーを置けるが、ヘッダーの並べ方と窓を動かすつまみの場所をページごとに決め直すことになる。フロントの作り直しが済むまで足さない
