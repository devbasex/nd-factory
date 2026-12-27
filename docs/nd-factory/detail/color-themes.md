---
covers:
  - "apps/web/scripts/theme-boot-plugin.ts"
  - "apps/web/src/screens/frame/theme-choice.tsx"
  - "apps/web/src/ui/color-theme.ts"
  - "apps/web/src/ui/theme*"
  - "apps/web/src/ui/themes/**"
---

# 配色テーマ

フロントの配色を、標準と、VS Code に初めから入っている 6 つのテーマから選ぶ。設定の「アカウント」の「一般」と、[アカウントのメニュー](web-navigation.md#ナビゲーション)に同じ欄を置き、どちらもアカウントの設定の同じ値を変える。

| 区分 | テーマ（contracts の `COLOR_THEMES` の値） |
| --- | --- |
| 標準（選んでいないとき） | `tokens.json` の配色（`standard`）。明暗は OS の設定に合わせる |
| ライト | Light Modern（`light-modern`）・Quiet Light（`quiet-light`）・Solarized Light（`solarized-light`） |
| ダーク | Dark Modern（`dark-modern`）・Monokai（`monokai`）・Solarized Dark（`solarized-dark`） |

| 決まり | 理由 |
| --- | --- |
| 利用者の行の `color_theme` に置く。選んでいなければ行に持たず、`users.get` は `standard` を返す。`users.update` は読んだ版を条件に置き換え、渡さなければ今の値を変えない | どの端末でも同じ配色になる。選ばない人の見た目を変えない。API と MCP からも同じく変えられ（Value 4）、この欄を知らない呼び手の更新で消さない |
| テーマは `ui/themes/<テーマ>.json` に、`tokens.json` の色のうち IdP のブランドの色のほかをすべて持つ。`scripts/build-tokens.ts` が明暗の土台（`tokens.json` か `tokens.dark.json`）に重ね、`:root[data-theme="<テーマ>"]` の組を出す。色の抜けはテストが落とす | 部品ごとの例外を作らず、色の組を足すだけでテーマが増える |
| テーマの組は OS の明暗の組より強く効き、`color-scheme` にテーマの明暗を書く | ダークのテーマなら OS がライトでもダークで出る。入力欄もテーマの明暗に合う |
| 出しているテーマは `<html>` の `data-theme` が持ち、標準では属性を付けない。明暗を読む所（文書の mermaid の図）は、OS の設定でなく `ui/color-theme.ts` から読む | OS の設定を直に読むと、選んだ配色と図の明暗が食い違う |
| 選んだらすぐ出し、保存のボタンも確認も出さない。`users.get` で今の値と版を読んでから `users.update` を直に送り、断られたか届かなければ、前に保存できたテーマへ戻して理由を出す | 戻せる操作なので、押したらすぐ行う。端末の送る列に置くと、後で断られたときにどの選びかが分からず戻せない |
| 選んだテーマは端末にも控える（`localStorage` の `nd-theme`。秘密を含まないので平文）。`ui/theme-boot.ts` を `scripts/theme-boot-plugin.ts` が要約値の付いた別のファイルにし、`<head>` から同期で読ませて最初の描画の前に属性を付ける。サインインの後は、起動が読んだアカウントの設定に合わせる | 開いた直後に別の配色を一瞬も出さない。インラインにしないので、CSP に `'unsafe-inline'` もハッシュも要らない。サインインの前も控えの配色で出る |
| 色は VS Code の各テーマ（microsoft/vscode の `extensions/theme-*`）のエディター・サイドバー・一覧・ボタン・リンク・コードの色分けの色から写す。状態の色は標準の明暗の値を使い、灰色の 2 つ（`neutral`・`pending`）だけテーマに合わせる。AA に届かない色は明るさだけを直す（直した値と理由は `ui/themes/README.md`） | 見慣れた VS Code の見た目にそろえる。状態の色は色調より見分けやすさを先にする |
| 変えないもの: IdP のブランドの色と、背景を書かない HTML の文書を白の上に描く決まり（[文書](documents.md)） | 各社の決まりと、文書の作り手が見る色を変えない |

- ライセンス: VS Code は MIT。Monokai・Quiet Light・Solarized は、VS Code の `cgmanifest.json` が元とする Colorsublime-Themes（MIT）による。表示は `ui/themes/NOTICE.md` に置く
- テーマの切り替えの部品（next-themes など）は、起動のスクリプトをインラインで入れて CSP を緩めることになるので使わない。CSS の変数は今の Style Dictionary で作り、テーマの重ねだけを足す（Value 15）
