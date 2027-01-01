# ヘルプ

フロントのどこからでも開ける「ヘルプ」に、nd-factory と NDF の使い方・設置・開発の文書を並べ、同じパネルで探して読めるようにする設計である。設計は 2026-12-26 に承認を受けた。目次のデータ・文書の取り込み・CI の検査と、ヘルプのパネル・サインインの前のページ・検索はできた。**本文の英語はまだ作っていない**（[作りの分け方](#作りの分け方)）。

nd-factory が回す開発（B）のための製品の機能である。文書の新しさを保つ巡回は NDF が受け持つ（[巡回](#巡回)）。

作る前は、フロントに文書への入口が無かった。使う人向けの文書は `docs/operations/` にあるが、設置や運用の文書と混ざっていて、迷った人は、だれかに聞くか、リポジトリを探すことになっていた（Value 1）。

## 承認で決めること

| # | 決めること | 推す案 | 理由 |
| --- | --- | --- | --- |
| 1 | 入口 | どの幅でも、ヘッダーの「承認待ち・問い合わせ」の左に「?」を置く | 1 回で開ける。人のマークのメニューに置くと 2 回かかる |
| 2 | 文書の出し方 | リポジトリの Markdown を、フロントを組み立てるときに入れ、フロントの中で描く | 追加の権限が要らず、フロントと同じ版の説明になる（[文書の出し方](#文書の出し方)） |
| 3 | サインインの前 | サインインのページからも、同じ文書を読めるようにする | サインインでつまずいた人が、直し方を読める。どの文書も公開のリポジトリにあり、隠すものが無い |
| 4 | ai-plugins のうち載せるもの | NDF だけ。ほかのプラグイン（`playwright-kit` と `mcp-*`）は載せない | セッションのイメージに入り、フロントの操作につながるのは NDF だけである |
| 5 | NDF の文書のバージョン | 正式版の最新。`ndf-pin.json` とは別の固定にする | `ndf-pin.json` は動いている NDF より遅れる（[NDF の文書のバージョン](#ndf-の文書のバージョン)） |
| 6 | 英語 | フロントの文言と、目次の題・説明は日本語と英語。本文は日本語だけで始める | 使う人の多くは日本語で読む。英語の本文は、ファイルを足せば出せる形にしておく（Value 5） |
| 7 | 新しく書く文書 | nd-factory に 11 本、ai-plugins に 4 本 | [足りない文書](#足りない文書) |

## 開き方

| 幅 | 開く | 目次へ戻る | 閉じる |
| --- | --- | --- | --- |
| 640 px 以上 | ヘッダーの「? ヘルプ」。メインペインに「ヘルプ」のタブが足され、前に出る | パネルの上の「← 目次」 | タブの「×」 |
| 640 px 未満 | ヘッダーの「?」。ヘッダーと下端の帯の間の全体に出る | 同じ | パネルの上の「閉じる」。開く前のページへ戻る |

- **[パネルの種類](panel-layout.md#パネルの種類) の表に 1 行を足す**。出現場所の初期値はメインペイン、動かせる、開ける数は 1、開ける幅はすべて。開く場所・閉じ方・場所の記憶は、ほかの種類と同じ決まりに任せる
- **プレビューのタブは使わない**。1 つだけのパネルの中で文書を替えるので、タブが溜まらない。会話と見比べたい人は、サブペインへ動かす
- もう開いているときに「?」を押すと、そのタブへ移る。読んでいた文書と位置は変えない
- 書きかけの文は、[見えないパネル](panel-layout.md#見えないパネル) の今の仕組みで残る。確認のダイアログは出さない
- [検索・コマンド](detail/web-ui.md#検索コマンド) にも「ヘルプを開く」を足す
- パネルの見出しは「ヘルプ」で、[文書の一覧](panel-layout-documents.md) とは分ける。文書の一覧はプロジェクトごとに中身も見られる人も違うが、ヘルプはだれが開いても同じである

### URL

ルート R30 `/help/:documentId?` を足す。`documentId` は目次の `id` で、無ければ目次、`#` の後は見出しである。文書を替えると履歴に積むので、「戻る」でも前の文書と目次へ戻れる。検索の語は URL に載せず、パネルの中だけで持つ。知らない `documentId` では目次を出し、「この文書は見つかりません」と添える。

サインインしていない人が R30 を開くと、サインインへ移さず、ヘッダーとサイドバーの無い 1 枚のページに同じ中身を出す。API は呼ばない。サインインのページの下の「ヘルプを見る」から開き、「サインインへ戻る」で戻る。設定のファイルを読めないとき、サインインの用意がまだのとき（設置の途中）、前のサインインを引き継げるか確かめられないとき（通信の失敗など）も、同じページで読める。直し方を読みたいのは、使えないときだからである。

### 部品

| 場所 | 責務 |
| --- | --- |
| `apps/web/src/screens/help/catalog.ts` | 目次の行を言語ごとに並べる。文書の中のリンクの行き先を決める |
| `apps/web/src/screens/help/help.tsx` | 目次と文書を描き、読んでいた位置を覚える。ヘルプを開いたときだけ読む |
| `apps/web/src/screens/help/bodies.ts` | 文書の本文を、要るものだけ読む。読み込み中か、読めなかったかを返す |
| `apps/web/src/screens/help/texts.ts` | 組み立てのときに、本文を見出しで区切り、検索で見る文字を作る |
| `apps/web/src/screens/help/search.ts` | 語を含む文書を選んで並べ、当たった所を切り出す |
| `apps/web/src/screens/frame/help-link.tsx` | ヘッダーの「?」 |
| `apps/web/scripts/help-plugin.ts` | 目次・本文・画像を、組み立てのときに入れる |

パネルとしての作りは [ヘルプのパネル](detail/panel-layout.md#ヘルプのパネル) にある。

## 目次

分類の下に、文書の題・1 行の説明・どちらの説明か（「nd-factory」か「NDF」）を並べる。いちばん上に、初めての人が最初に読む 1 本（[セットアップマニュアル](../operations/setup-manual.md)）を大きく出す。その最後から [開発の流れ](../operations/development-flow.md) へ進む。

| 分類 | 中身 | 読む人 |
| --- | --- | --- |
| セットアップ | 使い始めるまでと、PC・Chrome・NDF の用意 | 使う人 |
| 使い方 | 会話・承認・進捗・設定などのフロントの操作 | 使う人 |
| 開発の手順 | プロジェクトの始め方、計画と実行、Skill、NDF の設定 | 使う人 |
| うまくいかないとき | 症状から直し方を引く | 使う人 |
| 設置と運用 | AWS への設置、反映、控えから戻す | 設置・運用する人 |
| nd-factory と NDF を直す | この 2 つのリポジトリの開発 | 直す人 |

- **読む人は 3 つに分け、印を付けるだけにする**。隠したり、権限で出し分けたりしない。どれも公開の文書で、設置する人はまだサインインできないこともある。使う人の文書には印を付けない
- **両方にまたがる流れは「開発の流れ」の 1 本にまとめる**。フロントから頼み、NDF が開発し、承認して届くまでを書き、細かい所は NDF の「計画と実行で何が起きるか」と「承認待ち・問い合わせへの答え方」へ送る
- **外部の資料は末尾の「外部の資料」に分け、別のタブで開く**。検索と巡回の対象にしない

### 目次のデータ

2 つのファイルに分ける。`docs/nd-factory/help.json` は、NDF の巡回が読む形（[`doc-catalog.schema.json`](https://github.com/devbasex/ai-plugins/blob/main/plugins/ndf/contracts/schemas/doc-catalog.schema.json)）の目次である。NDF は決めた項目のほかを受けないので、フロントだけが使う値は `docs/nd-factory/help-page.json` に置く。フロントと CI の検査は両方を、巡回は `help.json` だけを読む。日本語の題と説明は `help.json` だけが持ち、`help-page.json` にも、ほかの所にも写さない（Value 10・13）。

`help.json`:

```json
{
  "version": 1,
  "include": [
    { "paths": ["docs/operations/*.md", "docs/nd-factory/manual/*.md"], "exclude": ["docs/operations/editor-measurement.md"] },
    { "repository": "devbasex/ai-plugins", "paths": ["docs/ndf/manual/*.md"] }
  ],
  "documents": [
    {
      "title": "セットアップマニュアル",
      "summary": "サインインから、最初のセッションを始めるまで",
      "section": "セットアップ",
      "path": "docs/operations/setup-manual.md",
      "covers": ["apps/web/src/screens/setup/**"]
    },
    {
      "title": "版とリリース",
      "summary": "NDF のバージョンの付け方と、正式版の出し方",
      "section": "nd-factory と NDF を直す",
      "repository": "devbasex/ai-plugins",
      "path": "docs/versioning-and-distribution.md",
      "covers": ["plugins/ndf/src/ndf/domains/release/**"]
    },
    {
      "title": "GitHub の公式の文書",
      "summary": "リポジトリ・Issue・Pull Request の使い方",
      "section": "外部の資料",
      "external": true,
      "url": "https://docs.github.com/"
    }
  ]
}
```

| 項目 | 決まり |
| --- | --- |
| `include` | 目次に載せる範囲。`paths` に当たる文書は、`documents` か `exclude` のどちらかに必ず載せる。範囲の外の文書も、`documents` に書けば載る |
| `documents` | 目次の行。フロントに出す順に並べる |
| `section` | 分類の名前。分類は、`help-page.json` の `sections` の順に出す |
| `repository` | 文書のあるリポジトリ。書かなければ nd-factory |
| `covers` | その文書が説明する機能のコードの範囲。文書のあるリポジトリの glob で、1 つ以上書く。文書より後にここが大きく変わると、巡回が AI に読ませる |
| `external` | 外部の資料の行。`url` を持ち、巡回も検査も行き先が開けるかを見ない |

`help-page.json`:

```json
{
  "version": 1,
  "source": { "repository": "devbasex/ai-plugins", "commit": "0123456789abcdef0123456789abcdef01234567", "tag": "ndf--v1.2.3" },
  "sections": [{ "section": "セットアップ", "id": "setup", "en": "Setup" }],
  "documents": [
    {
      "path": "docs/operations/setup-manual.md",
      "id": "setup-manual",
      "audience": "user",
      "first": true,
      "en": { "title": "Setup manual", "summary": "From signing in to starting your first session" }
    }
  ],
  "external": [{ "url": "https://docs.github.com/", "en": { "title": "GitHub Docs", "summary": "Using repositories, issues, and pull requests" } }],
  "excluded": [{ "path": "docs/operations/editor-measurement.md", "reason": "エディターの候補を測り直すときだけ使う" }]
}
```

| 項目 | 決まり |
| --- | --- |
| `source` | 取り込む NDF の文書の版（`commit` と `tag`）。nd-factory の文書は、フロントと同じコミットの中身を使うので版を持たない |
| `sections` | 分類の `id` と英語の名前。`section` で `help.json` の分類と対にする |
| `documents` | 文書ごとの値。`repository` と `path` で `help.json` の行と対にする |
| `documents` の `id` | URL に出る名前。重ねない。ファイルを動かしても変えない |
| `documents` の `audience` | `user`（使う人）・`operator`（設置・運用する人）・`contributor`（直す人） |
| `documents` の `first` | 最初に読む 1 本。ちょうど 1 つ |
| `en` | 英語の題と説明（分類は名前だけ）。日本語の文字は受けない |
| `external` | 外部の資料の英語の題と説明。`url` で対にする |
| `excluded` | `include` の `exclude` に書いた文書を載せない理由 |

`docs/operations/` から載せないのは、`browser-extension-store.md`（ストアに出す 1 人だけの作業）・`ci-checks.md`（このリポジトリの持ち主の設定）・`editor-measurement.md`・`retire-accounts-table.md`・`retire-unused-tables.md`（1 回だけの移行）の 5 本である。`docs/nd-factory/manual/` から載せないのは、フィーチャートグルで隠している機能の使い方の `beginner-setup.md`・`connectors.md`・`guide-mode.md`・`local-environment.md`・`problem-report.md`・`status-panel.md`・`terminal.md`（On にするときに目次へ移す）と、`verification-repositories.md`（nd-factory を開発するチームのオーナーだけの準備）の 8 本である。ai-plugins の `docs/ndf/manual/` から載せないのは、`guardian-approval.md`・`guardian-new-version.md`（案内があるまで使わない、子どものセッションの設定の使い方。使い始めるときに目次へ移す）の 2 本である。

形は zod で `packages/contracts/src/help.ts` に置き、JSON Schema（[`help.schema.json`](../../packages/contracts/schema/help.schema.json)・[`help-page.schema.json`](../../packages/contracts/schema/help-page.schema.json)）を作る。`help.json` の形は NDF の形より狭く、`section` と `covers` を必ず書かせる。NDF の形が変わって合わなくなると、CI の検査が落ちる。

## 文書の出し方

| 案 | 読むのに要る権限 | 版 | 判断 |
| --- | --- | --- | --- |
| **フロントを組み立てるときに Markdown を入れ、フロントで描く** | 無し | フロントと同じ | 採る。[文書ビューア](detail/documents.md) の描く部品をそのまま使える |
| 文書サイト（GitHub Pages）へリンクする | 無し | いつも `main` の先頭 | 採らない。同じパネルで読めず、設置した環境の版とずれる |
| 今の文書ビューアで GitHub から読む | プロジェクトの席と GitHub App | 選べる | 採らない。このリポジトリを登録していないチームが読めない |
| API に取り込み、API から返す | サインイン | API と同じ | 採らない。公開の文章のために、置き場と操作が増える |
| 文書を組み立てる仕組み（VitePress・Docusaurus など）で別のサイトを作る | 無し | 組み立てた版 | 採らない。別のページになり、パネルに入れるには枠が要る。見た目の部品も 2 つになる |

- **組み立て**: Vite のプラグイン（`apps/web/scripts/help-plugin.ts`）が 2 つのデータと文書を読み、`virtual:nd-help` として、目次（`catalog`・`page`）と、文書の `id` から引く本文と[検索で見る文字](#検索)を読む関数（`bodies`。文書ごとの塊）と、画像の URL（`images`）を渡す
- **ai-plugins の本文**: `commit` の中身を、組み立てのときに公開のリポジトリから Git で取る。取るのはファイルの一覧と、読む文書の中身と、その文書が出す画像だけである。文書の中身は 1 回の通信でまとめて取り、画像は 1 枚ずつ取る。どれも `node_modules/.cache` に置いて使い回す。取れなければ組み立てを失敗させ、欠けたまま配らない。`virtual:nd-help` を読むコードが無くても、組み立ての初めに読んで確かめる。反映の準備の段は、今も組み立ての前に同じリポジトリを読んでいる（NDF の契約の照合）ので、届く先は増えない
- **読み込み**: 本文は文書ごとの塊に分け、ヘルプのコードと目次の塊とは別に読む。ヘルプを開くと、検索の用意のために残りの本文も 1 本ずつ読む。先に文書を開くか語を入れたら、要る本文をすぐに読む。検索は、全部の本文がそろい、[探す形](#検索)にそろえ終えてから結果を出す（読み終えていない本文を「当たりが無い」と見せない）。読むのを待つ間は「読み込んでいます」と出す（[見本](mock/issue-3221-loading.png)）。読めなければ、題を残して「今は利用できません」と出し、「もう一度」で読み直す（[文書の見本](manual/images/help-failed.webp)・[検索の見本](mock/issue-3221-search-failed.png)）。「もう一度」は同じ URL の塊を読み直すだけなので、新しい版の反映で古い塊が無くなったときや、失敗した読み込みを覚えておくブラウザーでは読めない。そのときは、ページの読み込み直しが要る

  どの塊も gzip で 500 KB を超えないようにする。2027-01-01 に組み立てて測った値は次のとおり（1 KB は 1,000 バイト）。文書は 123 本（nd-factory の 51 本と ai-plugins の 72 本）で、本文の合計は 5,652 KB である。本文の塊には、本文のほかに[検索で見る文字](#検索)も入るので、本文だけのときの 2 倍近くになる

  | 測ったもの | gzip |
  | --- | --- |
  | 本文の合計（1 つにまとめて圧縮） | 1,212 KB。1 つの塊では 500 KB を超えるので分ける |
  | 目次とヘルプのコードを含む塊 | 36 KB |
  | いちばん大きい本文の塊（`approvals`） | 146 KB |
  | フロント全体で、いちばん大きい塊（起動の塊） | 495 KB |

  図を描く mermaid の配布物（gzip で 1,677 KB）は、束ねずにそのまま置くファイルで、塊に数えない。図のある文書を開いたときだけ読む
- **つながらないとき**: 文書ごとの本文の塊は、フロントのほかのファイルと一緒にすべて端末に保存する。一度も開いていない文書も読め、検索にも当たる（Value 3）。公開の文章なので、暗号化もサインアウトでの消去も要らない。画像は保存せず、代わりの文を出す
- **API と MCP**: 操作は足さない。読むだけの公開の文書で、AI は同じファイルをリポジトリから読める（Value 4）

### 描き方

描く部品は、文書ビューアの `markdown.ts`・`markdown-view.tsx` を使う。ai-plugins の本文も含め、無害化の決まりは変えない。文書の題はページの題として 1 回だけ出し、本文の先頭の題は外す。リンクと画像で違うのは次の 2 つである。

| もの | 文書ビューア | ヘルプ |
| --- | --- | --- |
| 画像 | 代わりの文と GitHub へのリンク | 同じリポジトリの相対パスの画像を、組み立てのときに取り込んで出す。外の URL の画像は出さない |
| 目次に無いファイルへのリンク | GitHub の同じコミット | `docs/nd-factory/` の文書は[文書サイト](https://devbasex.github.io/nd-factory/)、ほかは GitHub の同じコミット。どちらもログイン無しで開ける |

目次にある文書へのリンクは、リポジトリをまたいでも同じパネルで開く。題の下に「nd-factory 13.0.1-dev.4 の説明」のように、どの版の説明かを出す。

### NDF の文書のバージョン

セッションの NDF は、始めるたびに最新になる（[セッションのイメージ](detail/session-images.md)）。ヘルプは、正式版の最新に合わせる。

**`ndf-pin.json` は使わない。** 契約を照らす相手を決める値で、新しい NDF で契約か検査が食い違うと、直すまで上がらない。2026-12-26 の時点で固定は 12.4.28、正式版の最新は 12.15.0 である。上げる Pull Request（[#2624](https://github.com/devbasex/nd-factory/pull/2624)）は、NDF の契約の照合は通ったが、`check` が落ちて止まっている。文書はコードの都合を待たなくてよい。

- `help-page.json` の `commit` と `tag` を、Renovate が正式版のタグごとに上げる。`ndf-pin.json` とは別の Pull Request になるよう、依存の名前を分ける。検査が通れば自動でマージされる
- ずれる時間は、Renovate の間隔と反映の時間の合計になる。NDF を始めた直後のセッションでは、説明が 1 つ前の版のことがある。どの版の説明かは、文書の題の下で分かる
- コミットで固定するのは、同じコミットのフロントから、いつも同じ中身を作るためである。ツールの版ではないので、[版を固定しない](detail/session-images.md#版を固定しない) の決まりには当たらない

ai-plugins の載せる範囲に新しい文書が足されると、`include` の検査で、版を上げる Pull Request が落ちる。その間も、前の版の文書は読める。目次の行と版の更新を 1 つの Pull Request で入れて直す。

## 検索

目次の上の欄に語を入れると、打つたびに絞る。サーバーも AI も使わない。

1. 語と文書の両方を NFKC でそろえ、小文字にする。全角と半角、大文字と小文字を区別しない
2. 空白で分けた語の**すべて**を、題・説明・見出し・本文のどこかに含む文書を残す
3. 題に当たったものを先に、次に使う人の文書を先に、最後に見出し・本文の順に並べる
4. 当たった見出しと前後の文を出し、語に印を付ける。押すと、その見出しへ移る。1 本の文書で出すのは、語がいちばん多く当たった見出し 1 つで、同じ数なら見出しに当たったものを選ぶ。題か説明にだけ当たった文書は、目次と同じ説明を出し、押すと先頭を開く

見出しの行き先を表示とそろえるため、探す本文は、文書を描くのと同じ構文木から作る。作るのは組み立てのときで、見出しで区切った文字を、本文と同じ塊に入れて配る。文書は 2027-01-01 に 123 本・約 230 万文字あり、ブラウザーで全部を解析すると、語を入れてから数秒のあいだ入力が止まるためである。ブラウザーは、ヘルプを開いている間に 1 本ずつ読み、文字をそろえるだけにする。そろえ終える前に語を入れたときも、残りを 1 本ずつそろえ、その間は「読み込んでいます」と出す。まとめてそろえると、その間は入力も表示も止まるためである。語のそろえ方と分け方は、[検索・コマンド](detail/web-ui.md#検索コマンド) と同じ関数を使う。外部の資料は探さない。

当たりが無ければ「「（語）」に当たる文書がありません。別の語か、短い語で試してください。」と、目次へ戻るボタンを出す。変換の途中では絞らない。文書から目次へ戻っても、語は残す。

| 案 | 1 週間のダウンロード | ライセンス | 判断 |
| --- | --- | --- | --- |
| **文字列が含まれるかだけを見る（自前、約 100 行）** | — | — | 採る。日本語を語に分けなくてよい |
| [MiniSearch](https://github.com/lucaong/minisearch) 7.3.0 | 約 749 万 | MIT | 採らない。空白で語を分けるので、日本語には分け方を自前で足す。索引の量も増える |
| [Fuse.js](https://github.com/krisk/Fuse) 7.5.0 | 約 1,913 万 | Apache-2.0 | 採らない。あいまいに当てるので、関係の無い文書が混ざる |
| [FlexSearch](https://github.com/nextapps-de/flexsearch) 0.8.212 | 約 116 万 | Apache-2.0 | 採らない。日本語の分け方は自前になる。最後の更新は 2025-09 |

ダウンロードは 2026-12-18〜24 の値である。自前にする（Value 15 の「できるだけ避ける」に対する）理由は、量が少ないことにある。測ったときの文書を 3 倍にした 57 本・約 1.3 MB でも、語が含まれるかを全文で見る処理は、200 回の中央値で 0.1 ms かからなかった（2026-12-26、Node.js 24。そろえる処理は最初の 1 回だけなので含まない）。数百本を超えるか、言い換えでも当てたくなったら、MiniSearch を比べ直す。

## 日本語と英語

- フロントの文言は、今の翻訳のファイルに日本語と英語を足す。目次の題・説明・分類は、日本語を `help.json`、英語を `help-page.json` が持つ
- 英語の表示では、日本語の本文に「This guide is available in Japanese only.」と添える
- 本文の英語は、同じ場所の `<名前>.en.md` に置く。取り込みはまだ無く、最初の 1 本を足すときに作る。英語の表示では、あればそれを出し、検索も表示する本文を探す
- 英語の本文は、要る人が出てから足す。訳は日本語の版とずれやすく、巡回する量も倍になる

## 足りない文書

設計の後に、nd-factory の `workspace.md`・`own-issues.md`（自分の Issue とチケットを計画に入れる）・`help.md`（ヘルプの使い方）・`secret-entry.md`（会話の中のカードでのシークレットの登録と接続の確認）・`approvals.md`（承認待ち・問い合わせに答える）・`documents.md`（プロジェクトの文書を読む）・`conversation.md`（会話で頼む・止める・続ける）・`sessions.md`（セッションを始める・止める・続ける）・`progress.md`（進捗を見る・順番を変える）・`mission.md`（ミッションモードで相談し、設定の案を確定する）・`teams-and-projects.md`（招待・プロジェクトの作成と移管）・`secrets-and-logins.md`（設定でのシークレットの登録とログイン）・`troubleshooting.md`（症状から直し方を探す）・`machines.md`（PC の登録と更新、休ませる・終了する・切り離すの違い）、ai-plugins の `requirement-approval.md`（作り始める前の承認に答える）ができた。この 15 本は目次に載せてある。ai-plugins の分は、下の表の 4 本と、`change-order.md`（進む順番を変える）・`acceptance-check.md`（人にしかできない確認）・`slack-reading.md`（Slack を AI に読んでもらう）もでき、目次に載せてある（NDF 12.19.0）。

フロントのルートの表・設定の項目・[パネルの種類](panel-layout.md#パネルの種類) と、今ある文書を照らした（2026-12-26）。題と 1 行の説明は、目次のデータにある。

### nd-factory に書く（`docs/nd-factory/manual/`）

挙げた文書はすべてできた。

### ai-plugins に書く（`docs/ndf/manual/`）

| ファイル | 書くこと | 今ある説明 |
| --- | --- | --- |
| `plan-and-run.md` | 計画（`ndf supervisor`）と実行（`ndf run`）の工程、承認の種類と出る条件、止まったとき | README にコマンドの表だけ |
| `skills.md` | 主な Skill と、使う場面 | README に数と置き場だけ |
| `settings.md` | `.ndf/` に置くものと、段階・承認・通知の変え方 | README の章に分かれている |
| `install-and-update.md` | 入れ方、バージョンの上げ方、前の版への戻し方 | `docs/versioning-and-distribution.md` に、出す人の手順と一緒にある |

### 今ある文書の直し

- ai-plugins の `docs/plugin-development-guide.md` と `docs/versioning-and-distribution.md` は、直す人向けにそのまま載せる。`plugins/ndf/README.md` と `docs/project-overview.md` は載せない。構成の説明が主で、使う人の文書は上の 4 本が受け持つ

### 書き方

- NDF の「マニュアル」の決まりに従う（[devbasex/ai-plugins#7193](https://github.com/devbasex/ai-plugins/issues/7193)）。エンジニアでない人が読める文にし、キャプチャを付け、事情を知らない AI に読ませて直す。置き場も、その決まりの `docs/<対象>/manual/` に合わせる
- **長いマニュアルは、読む場面ごとにファイルを分ける**。マニュアルを直すたびに、AI が直す文書を読み、事情を知らない AI にも読ませて確かめるので、1 本が長いほど、小さな直しでも読ませる量が増える。承認待ち・問い合わせは、入口の `approvals.md`（全体の流れ・一覧・読み方・答え方）から、`approvals-notices.md`（通知）・`approvals-gates.md`（承認の種類ごとの答え方）・`approvals-questions.md`（質問と検証依頼）・`approvals-cases.md`（いつもと違う表示）・`approvals-after.md`（答えた後）へ分けた
- 分けたマニュアルは、全体の流れと言葉の説明を入口の 1 本にだけ書き、ほかからリンクする。同じ説明が何本にも残ると、片方だけが古くなるためである。目次には 1 本ずつ載せ、`covers` もその場面で使うフロントのファイルだけにする
- キャプチャは作り物の値だけで撮る。実在の環境の名前・URL・アカウント・個人の情報を写さない（Value 7）
- **フロントで使えない機能は書かない**。設計だけのもの（ターミナル・Google アカウント）と、トグルで隠しているもの（コネクタ）は、使えるようになってから足す。見つけるのは巡回の役目である

## CI の検査

`tools/test/` の `help-catalog.test.ts` と `help-catalog.integration.test.ts` が、次のどれかで落とす。前の 1 つは、誤りの種類ごとのテストと、nd-factory の分を見る。後の 1 つは、ai-plugins を取って両方を見るので、`check-static` の結合のテストで動かす。

| 落とすもの | 見る範囲 |
| --- | --- |
| 2 つのデータの形の誤り（NDF の形との食い違いを含む）、`id` の重なり、`first` が 1 つでない、片方にだけある行 | 2 つのデータの全体 |
| 目次にあるのに無い文書、`include` の `paths` に当たるのに `documents` にも `exclude` にも無い文書、何にも当たらない `covers` | nd-factory と、`commit` の ai-plugins |
| 文書の中の切れたリンク（ファイル・見出し・画像） | 目次にある文書 |

リンクは、`nd-factory-docs.test.ts` が `docs/operations/` などを見るのと同じ関数（`tools/test/support/docs-text.ts`）で見る。ai-plugins の分は、組み立てと同じ部品で取る。実在の値が混ざっていないかは、今の漏れの検査が文書も見ている。キャプチャの中の文字は検査で読めないので、撮る環境を見本のデータ（`vite` の `dummy`）だけにして防ぐ。

## 巡回

文書が古くなっていないかと、説明の無い機能が無いかは、NDF の[文書の巡回](https://github.com/devbasex/ai-plugins/issues/7224)が見る。`.ndf/project.json` の `workflow.doc_patrol.catalog` に `docs/nd-factory/help.json` を書いて始める。始める契機と間隔は、NDF の既定（コードの変更が 3,000 行を超えたときと本番のリリース。前の巡回から 3 日は空ける）のままにし、設定には書かない。

最初の 1 回は起点を決めるだけで、目次と文書の食い違いは見るが、AI には読ませない。結果は `ndf supervisor --status` の `doc_patrol` に出る。

ai-plugins の巡回は、ai-plugins の `.ndf/project.json` の設定で始まる。目次は 1 つなので、そちらには `catalog` に加えて `"repository": "devbasex/nd-factory"` を書き、この `help.json` を指す。

**NDF 12.20.4 の巡回は、切れていないリンク 15 件を、切れていると報告する**（2026-12-27 に、巡回と同じ関数で確かめた）。Git で追跡しているファイルだけを見るので、断片から組み立てる設計書（`detail/secrets.md` など）が無いと読む。NDF が直るまで、巡回の起票に載るこの種の行は直さない。このリポジトリのリンクは [CI の検査](#ci-の検査) が見ている。

## 作りの分け方

承認の後に、次の 1 行を 1 件の Issue にする。1 が済めば、ほかは並べて進められる。

| 順 | リポジトリ | 作るもの | 待つもの |
| --- | --- | --- | --- |
| 1 | nd-factory | 目次のデータと形、組み立てへの取り込み（ai-plugins を含む）、Renovate の設定、CI の検査。今ある文書を載せる | 設計の承認 |
| 2 | nd-factory | ヘルプのパネル、ヘッダーの入口、R30、サインインの前のページ、画像とリンク | 1 |
| 3 | nd-factory | 検索 | 2 |
| 4 | nd-factory | 会話まわりの 4 本（`conversation`・`sessions`・`approvals`・`progress`）。できた | 1 |
| 5 | nd-factory | 設定まわりの 6 本（`workspace`・`documents`・`mission`・`teams-and-projects`・`secrets-and-logins`・`troubleshooting`）。できた | 1 |
| 6 | nd-factory | `machines.md`（#1772 をこの置き場に合わせる）。できた | 1 と、#1772 が待つもの |
| 7 | ai-plugins | `docs/ndf/manual/` の 4 本 | 設計の承認 |
| 8 | nd-factory | 7 の文書を目次に載せ、NDF の版を上げる。巡回の設定を入れる | 1・7 と、devbasex/ai-plugins#7224 |

### 受け入れ条件と、作る Issue

| #2619 の受け入れ条件 | 順 | 見るもの |
| --- | --- | --- |
| 1 回の操作でメインペインに開き、文書を読んで目次へ戻れ、閉じると会話と書きかけの文が残っている（390 px の幅も） | 2 | e2e |
| GitHub にも Google にもログインしていない人が、目次のすべての文書を読める | 2 | e2e。サインインせず、外への通信を止めて全部を開く |
| 題・見出し・本文で絞られ、当たりが無いときはそう出る | 3 | 単体テストと e2e |
| 無くなった文書・切れたリンク・目次に無い文書で CI が落ちる | 1 | `tools/test/` のテスト |
| nd-factory と ai-plugins の両方が目次にあり、同じパネルで読めて、検索に当たる | 1・2・3 | e2e。1 で載せる直す人向けの 2 本で確かめられる |
| 挙げた足りない文書がすべてある | 4〜8 | 目次にあり、1 の検査が通ること |
| 実在の値が、文書とキャプチャに無い | 4〜7 | 漏れの検査と、見本のデータだけで撮ること |
| 日本語と英語の文言がある | 1・2・3 | 翻訳のファイルの今の検査と、`help-page.json` の形 |

## 確かめていないこと

| 何を | 確かめる所 | 問題が起きたときの影響 |
| --- | --- | --- |
| Renovate が、同じリポジトリの 2 つの固定を別の Pull Request に分けるか | 順 1 の後の、最初の NDF の正式版 | 分かれなければ、ヘルプの NDF の版も `ndf-pin.json` と一緒に止まる。今は依存の名前で分けている。足りなければ `groupName` でも分ける |
