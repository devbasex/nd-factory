# リリースチャンネルのモック

設定の「アカウント」で、安定版（stable）と最新版（dev）のどちらを使うかを選ぶ「リリースチャンネル」の項目を、押して試せる（#2695）。まだ作っていない。設計は [リリースチャンネル](../../release-channels.md) にある。

## 見方と、直した後の確認

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/release-channels/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/release-channels/index.html npm run mock:up` で開く。番号と PC の名前は作り物で、何も送らない。

上端の帯で、場面（`?scene=`）・幅（`&view=` に `pc` か `phone`）・配色（`&color=` に `light` か `dark`）を選ぶ。実際のフロントには、この帯を出さない。

モックを直したら、`node docs/nd-factory/mock/release-channels/check.mjs http://127.0.0.1:8000/release-channels/index.html` を打つ。すべての場面・2 つの幅・明暗の組で、はみ出さないこと・押す所が 44 px 以上あること・axe の違反が無いことを見る。続けて、1 回押すと替わること・替えられないときに押せず理由が出ることを見る。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。

## 決めたこと

- **2 つを並べ、使用中のものに印を付ける**。違いを読み比べてから、1 回押すだけで替えられる
- **確認のダイアログを出さない**。替え直せる操作である。安定版に戻せない期間があり得ることは、最新版の説明に初めから書く
- **替えられないときは、ボタンを消さずに押せない形にする**。すぐ下に、理由と、いつ替えられるようになるかを書く
- **替えている間は、PC ごとの進み具合を出す**。つながっていない PC は、次につながったときに替わると示す
- **見せる番号は 1 つにする**。部品の番号は「部品のバージョン」を開いたときだけ出す
- **権限なしの場面は無い**。自分のアカウントの設定だけを出すので、読めない人がいない

## 画像

| 場面 | 値 | 1280 px | 390 px |
| --- | --- | --- | --- |
| 最新版を使っている（安定版に替えられる） | `dev` | [画像](issue-2695-pc-dev.png) | [画像](issue-2695-phone-dev.png) |
| 安定版を使っている | `stable` | [画像](issue-2695-pc-stable.png) | [画像](issue-2695-phone-stable.png) |
| 安定版に替えられない | `blocked` | [画像](issue-2695-pc-blocked.png) | [画像](issue-2695-phone-blocked.png) |
| 替えている途中 | `switching` | [画像](issue-2695-pc-switching.png) | [画像](issue-2695-phone-switching.png) |
| 送っていない操作が残っている | `unsent` | [画像](issue-2695-pc-unsent.png) | [画像](issue-2695-phone-unsent.png) |
| 安定版がまだ無い | `none` | [画像](issue-2695-pc-none.png) | [画像](issue-2695-phone-none.png) |
| 読み込み中 | `loading` | [画像](issue-2695-pc-loading.png) | [画像](issue-2695-phone-loading.png) |
| 読めない | `error` | [画像](issue-2695-pc-error.png) | [画像](issue-2695-phone-error.png) |
| オフライン | `offline` | [画像](issue-2695-pc-offline.png) | [画像](issue-2695-phone-offline.png) |
