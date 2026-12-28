# 配色テーマの色

VS Code（microsoft/vscode の `extensions/theme-*`、2026-12-20 の `main`）のテーマの定義から写した色の組である。決まりは `docs/nd-factory/detail/color-themes.md` に、元のライセンスは [NOTICE.md](NOTICE.md) にある。

## AA に届かず直した色

元の値 → 直した値。どれも、その色を重ねる地との対比が 4.5:1（フォーカスと枠線は 3:1）に届かなかったので、色相を保って明るさだけを直した。VS Code の定義に無い色（補足の文字・面・薄いアクセントなど）は、そのテーマの色から選んだ。

| テーマ | 直した色 |
| --- | --- |
| Light Modern | 危険の色 `errorForeground` #F85149 → #C72E24、数 #098658 → #077A50 |
| Quiet Light | 注釈 #AAAAAA → #6E6E6E、文字列 #448C27 → #3D7D22、数 #9C5D27 → #8F5523、削除 #C73D20 → #B5361C、リンク（予約語の色 #4B69C6 を使う）→ #3A55A8、フォーカス #9769DC → #6C3FB8、危険の文字 #CD3131 → #B42318 |
| Solarized Light | 文字 #657B83 → #3C4F56、補足 → #4F6168、選択 #DFCA88 → #E6D9AE、主のボタン #AC9D57 → #7A6B24、リンク・名前 #268BD2 → #175A8F、注釈 #93A1A1 → #576565、予約語 #859900 → #556300、文字列 #2AA198 → #16716A、数 #D33682 → #A8286A、削除と危険 #DC322F → #B0281F、フォーカス #B49471 → #8A6A45 |
| Dark Modern | 補足 #9D9D9D → #A8A8A8、フォーカス #0078D4 → #2B95EA |
| Monokai | 選択 #75715E → #414339（白い文字が届かない）、補足 #75715E → #B3AF9A、注釈 #88846F → #9A9680、予約語と危険の文字 #F92672 → #FF5C8D・#FF5F8F、主のボタン #75715E → 地 #A6E22E と文字 #272822 |
| Solarized Dark | 文字 #839496 → #C3CCCC、補足 → #B0BCBC、選択 #005A6F → #004A5C、主のボタン #2AA19899 → 地 #2AA198 と文字 #002B36、リンク・名前 #268BD2 → #7CC2F0、注釈 #586E75 → #8A9EA4、予約語 #859900 → #A3B800、文字列 #2AA198 → #3CC2B8、数 #D33682 → #F27AB0、危険の枠線 #DC322F → #F0504C、フォーカス #2AA19899 → #3CC2B8 |

### 端末の色

`terminal` の 6 色は、VS Code の `terminal.ansi*`（2026-12-28 の `main`）から写し、`surface` との対比が 4.5:1 に届かない色の明るさだけを直した。Light Modern・Quiet Light・標準のライトは VS Code の明るいテーマの既定の色、Dark Modern と標準のダークは暗いテーマの既定の色を使う（どれもテーマの定義に端末の色を持たない）。

| テーマ | 直した色 |
| --- | --- |
| 標準のライト・Light Modern・Quiet Light | 黄 #949800 → #767900、シアン #0598BC → #04809E |
| 標準のダーク | 赤 #CD3131 → #E07D7D、青 #2472C8 → #5C9CE2、マゼンタ #BC3FBC → #D176D1 |
| Solarized Light | 赤 #DC322F → #D72724、緑 #859900 → #687800、黄 #B58900 → #8C6A00、青 #268BD2 → #2074AF、マゼンタ #D33682 → #CD2D7A、シアン #2AA198 → #217D76 |
| Dark Modern | 赤 #CD3131 → #D96262、青 #2472C8 → #408ADD、マゼンタ #BC3FBC → #C95DC9 |
| Monokai | 赤 #C4265E → #E36F98、青 #6A7EC8 → #8293D1、マゼンタ #8C6BC8 → #A389D3 |
| Solarized Dark | 赤 #DC322F → #E87977、緑 #859900 → #8EA300、黄 #B58900 → #C29300、青 #268BD2 → #48A0DE、マゼンタ #D33682 → #E177AA、シアン #2AA198 → #2DABA2 |

テーマを足すときは、`tokens.json` の色のうち `brand` と `role` のほかをすべて持つ `<テーマ>.json` を置き、`packages/contracts/src/values.ts` の `COLOR_THEMES` と `../themes.ts` の明暗の表に足して `npm run generate` を打つ。抜けと対比は `apps/web/test/build-tokens.test.ts` が落とす。
