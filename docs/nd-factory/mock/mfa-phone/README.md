# 「スマートフォンで確かめる」のモック

PC の追加認証で番号を出して待つところと、スマートフォンで通知を開いて番号を入れ、指紋か顔で答えるところを押して試せる。設計は [スマートフォンで確かめる](../../mfa-phone.md) にあり、写しもそこに並べる。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/mfa-phone/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/mfa-phone/index.html npm run mock:up` で開く。

上端の帯で場面と配色を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| PC の場面 | `?scene=` の後に、`choose`（手段を選ぶ）・`sending`・`wait`（答えを待つ）・`denied`（断られた）・`mismatch`（番号が違った）・`expired`・`replaced`・`limited`（続けて出しすぎた）・`prepare`（準備が要る）・`offline`・`passed`（通った） |
| スマートフォンの場面 | 同じく、`notice`（通知）・`enter`（番号を入れる）・`again`（1 回押して始める）・`checking`・`answered`・`wrong`・`refused`（断った）・`ended`（終わった依頼）・`loading`・`error`・`cut`（オフライン） |
| 配色 | `&color=` の後に、`light`・`dark` |

名前・番号・日時は作り物で、通知は送らず、パスキーも呼び出さない。正しい番号は `47` だけである。点線のボタンは、端末の確かめや相手の端末の代わりである。

モックを直したら、`node docs/nd-factory/mock/mfa-phone/check.mjs http://127.0.0.1:8000/mfa-phone/index.html` を打つ。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、場面ごとの写しをそこへ書く。設計書に載せるのは、そのうち通知だけである。PC の側とスマートフォンの確かめのページは、実装したものの写しを載せる。マニュアルにもある場面は [マニュアルの画像](../../manual/images/)（`mfa-phone-*.webp` と `mfa-register-confirm.webp`）を参照し、マニュアルに無い場面だけをここに `issue-<番号>-phone-*.webp`（スマートフォン）か `issue-<番号>-pc-*.webp`（PC）として置く。
