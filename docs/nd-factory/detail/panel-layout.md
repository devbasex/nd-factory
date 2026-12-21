---
covers:
  - "apps/web/src/screens/frame/panel-layout.tsx"
  - "apps/web/src/screens/frame/panel-dock.ts"
  - "apps/web/src/screens/frame/panel-hosts.tsx"
  - "apps/web/src/screens/frame/kept-layout.ts"
  - "apps/web/src/ui/panels.ts"
  - "apps/web/src/ui/panel-body.ts"
---
# パネルの配置の作り

承認を受けた設計 [パネルの配置](../panel-layout.md) のうち、できた部分の作りを書く。チャットモードの枠で 1024 px 以上に限り、左ペイン・会話・補助パネルを Dockview の 3 つのパネルに置き、利用者がドラッグ・「⋯」・キーボードで動かせる。1024 px 未満は Dockview を描かず、今の枠（[フロントの土台](web-foundation.md#パネルの配置)）のまま描く。

## モジュールの構成

| まとまり | 場所 | 責務 |
| --- | --- | --- |
| 種類の表と初めの配置 | `apps/web/src/ui/panels.ts` | パネルの種類・下限の幅・閉じられるか・初めの配置 |
| 配置 | `apps/web/src/screens/frame/panel-layout.tsx` | Dockview を描き、タブ・「⋯」・境目のキーボード・閉じ方・覚えた配置の読み書きをつなぐ |
| 枠との口 | `apps/web/src/screens/frame/panel-dock.ts` | 枠が 1 度だけ作り、配置が Dockview を結ぶ口（補助パネルを開く・閉じる・広げる・初めの配置に戻す）。枠は 1024 px 未満でも使うので Dockview の型だけを使い、Dockview は 1024 px 以上でだけ遅れて読み込む（[束ねた JS の量](../panel-layout.md#束ねた-js-の量)） |
| 描き先 | `apps/web/src/screens/frame/panel-hosts.tsx` | 中身を portal で描く要素と、それを付け替える部品 |
| 覚える所 | `apps/web/src/screens/frame/kept-layout.ts` | 配置を端末に版とともに置き、読めない値を捨てる |
| 送る欄 | `apps/web/src/ui/panel-body.ts` | パネルの中でスクロールする欄の選び方 |

## 入れた版と境目のキーボード

`apps/web` の依存に `dockview-react` を版 8.11.1 に固定して入れている（2026-12-20 の npm の最新版）。依存は同じ版の `dockview` と `dockview-core` だけで、3 つとも MIT である。保守の状況は[ライブラリ](../panel-layout.md#ライブラリ)の表のとおり（2026-12-20 に push）で、版は Renovate が上げる。配置の土台は次の 3 つである。

| 置いたもの | 場所 | 中身 |
| --- | --- | --- |
| パネルの種類の表 | `apps/web/src/ui/panels.ts` の `PANEL_KINDS` | 種類の id（Dockview の部品の名前にも使う）・題（翻訳のキー）・今どの部品を描くか・開ける幅（phone・tablet・desktop）。今は左ペイン（`session`）・会話（`chat`）・補助パネル（`side`）の 3 つで、[パネルの種類](../panel-layout.md#パネルの種類) の 7 つへは子の Issue で分ける |
| 初めの配置 | 同じファイルの `initialLayout` | Dockview の `addPanel` へ順に渡す定義。会話を置き、その左にセッション（今の左ペインの幅。既定は 270 px）、右に補助パネル（今の進捗の幅。既定は `size.panel` の 360 px）を足す。単体テスト（`apps/web/test/panels.test.ts`）が本物の Dockview に置き、左から 3 つの組の並びを assert する |
| 色の当て方 | `apps/web/src/ui/ui.css` の `.nd-panels` | Dockview の色の CSS の変数を今の色のトークン（`--color-*`）へ当てる（[色](../panel-layout.md#色)） |

Dockview の CSS（`dockview.css`）は、配置を描く部品（`screens/frame/panel-layout.tsx`）が読み込む。

## 初めの配置の描き方

1024 px 以上に限り、今の左ペイン・会話・補助パネルを 3 つのパネルとして描く。

- 中身はパネルの外の要素（`screens/frame/panel-hosts.tsx`）へ portal で描き、その要素だけを枠か Dockview のパネルへ付け替える。幅を跨いでも作り直さない。付け替える間に外れたフォーカスは、付け替えた後に同じ要素へ戻す
- パネルの間の線は `--dv-separator-border` で引き、`.nd-panels` で `--color-border` へ当てる。CSP は変えない。どちらも e2e（`e2e/panel-layout.spec.ts`）が確かめる。1024 px 未満は Dockview を描かない

## 動かす・覚える

並べ方と幅は Dockview が決める。[動かし方](../panel-layout.md#動かし方) の操作と [配置を覚える所](../panel-layout.md#配置を覚える所) の作りは次のとおりである。

- **ヘッダーと下端の帯の間を Dockview が並べ、ページはスクロールしない**。中身はパネルの中の欄（`.nd-panels .nd-body`）でスクロールする。会話の読む位置・末尾への送り・新しい版の後に戻す位置は、ページの代わりにその欄を測る（`screens/conversation.tsx`・`sw/kept-scroll.ts`、選び方は `ui/panel-body.ts` の 1 か所）。上と下に留める部品は、パネルの上端と下端にそろえる。設定の欄を開いたときは、タブの列の分だけ減った高さでも入力が見えるよう、欄の見出しをパネルの上端へ送る
- **ドラッグは Dockview のまま使う**。マウスは HTML5 のドラッグ、タッチは長押しからのポインターの事象で動く。タッチの端末の枠（`playwright.config.ts` の `touch`。1194 px でタッチを持つ）の e2e（`e2e/panel-layout-touch.spec.ts`）が、指でタブをまとめて分けられることを確かめたので、タッチでもドラッグを止めない
- **「⋯」は組ごとにタブの列の右端に置く**（`rightHeaderActionsComponent`）。中身は今のメニューの部品（`ui/menu.tsx`）で、「右に分ける」「下に分ける」（組にタブが 2 つ以上あるとき）・「（組の名前）へ移動」・「最大化する」「元の大きさに戻す」・「このパネルを閉じる」・「初めの配置に戻す」。どれも Dockview の API（パネルを移す・組を最大化する）を呼ぶ。「初めの配置に戻す」は検索・コマンドにも置く
- **タブは自前の小さな部品にする**。Dockview の既定のタブは「×」をボタンにしてタブ（`role="tab"`）の中に置くので、読み上げの検査（nested-interactive）が落ちる。「×」はポインターの操作だけのものにし、キーボードではタブにフォーカスして Delete か「⋯」で閉じる。中ボタンでも閉じ、ダブルクリックで最大化して戻す。Dockview のタブの列も Delete と Backspace でパネルを閉じるので、その前で受け、種類ごとの閉じ方へつなぐ
- **閉じ方は種類ごとに今の操作へつなぐ**。セッションは左ペインを閉じた形（開くボタンだけの細い列を配置の左に置く）にし、補助パネルは URL からパネルの値を外す。会話のパネルは今開いているページの中身なので、[セッションのタブ](../panel-layout.md#セッションのタブ)（子の Issue 3）までは閉じる操作を出さない。そのため最後のパネルを閉じた空の組はまだ起きない
- **境目には `separator` の役とフォーカスを付け、矢印キー（16 px ずつ）・Home・End・ダブルクリックを、ドラッグと同じポインターの事象に置き換えて Dockview へ渡す**。下限と上限もドラッグと同じに効く。読み上げの値は、境目の左（上）の組の大きさ
- **窓の大きさが変わったときは、VS Code と同じく列の最後の組が差を受ける**（`proportionalLayout: false`）。左ペインの幅を保ち、狭めると右の組から下限まで縮め、残りを左の組から縮める。割合で縮めると、補助パネルを閉じるたびに左ペインの幅が変わるためである
- **下限は、会話のパネルが会話の欄 400 px と左右の余白（464 px）、補助パネルが 280 px、セッションが今の分割線の下限の 200 px**。上限は置かない
- **補助パネルは、開いている間だけ配置に出す**。閉じると、1 つだけの組なら組を見えなくして場所と大きさを残し、ほかのパネルと同じ組なら外す。開き直すと同じ場所に出し、無ければ会話の右に足す。足す幅は覚えた幅で、入らなければ左ペインの幅と会話の下限を残して下限まで縮める。エディターの「広げる」（`&wide=1`）は補助パネルの組を最大化する。幅は進捗と資料で分けず、配置の 1 つの大きさにする。分けて覚える形は、補助パネルを進捗と問い合わせのパネルに分けるとき（子の Issue 4）に、パネルごとの大きさになる
- **配置は `nd-panel-layout` に、版（`PANEL_LAYOUT_VERSION`）とともに置く**（`screens/frame/kept-layout.ts`）。Dockview の JSON からタブの題を除いた値で、知らない種類や会話の無い値・版の違う値・読めない値は捨てて初めの配置にする。サインアウトでメモリと一緒に消す。初めの配置の大きさは、今の左ペインの幅（`nd-side-pane`）と補助パネルの幅（`nd-panel-width` の進捗）を引き継ぐ。境目で左ペインの幅を変えたら `nd-side-pane` にも書き、閉じて開き直したときに同じ幅で出す。窓の大きさで縮んだ幅は書かない

**境目の矢印キーの操作は、無償の部分に無い**。版 8.11.1 の `dockview-core` を読み、jsdom に初めの配置を置いて確かめた。境目（`.dv-sash`）は `pointerdown` だけを受け、`tabindex`・`role`・`keydown` の処理を持たないので、フォーカスが届かず矢印キーで動かない。キーボードで受けるのはタブの列（`tablist`・`tab`・`tabpanel` の役と、矢印・Home・End での移動）だけだった。そこで、上のとおり境目にフォーカスと `separator` の役を付け、キーをドラッグと同じ事象に置き換えた。今の分割線の部品（`ui/side-divider.tsx`）は、1024 px 未満の左ペインと「承認待ち・問い合わせ」の右のパネルで使い続ける。
