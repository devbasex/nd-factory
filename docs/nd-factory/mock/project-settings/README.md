# プロジェクトの設定のモック

設定の区分「プロジェクト」。一覧・項目の行・リポジトリの行・その場の保存と「元に戻す」を押して試せる。前の URL が移る先と、アクションの数も見られる。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/project-settings/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/project-settings/index.html npm run mock:up` で開く。設計は [プロジェクトの設定](../../project-settings.md) にある。値は作り物で、読み込み直すと戻る。シークレットの登録の欄は、数を数えるための簡単な形である（中の形は #2281 が決める）。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。始まりは会話を開いている所で、アクションの数はそこから数える。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 場面 | `?scene=` の後に、`missing`（足りない）・`done`（全部済み）・`member`（権限が無い）・`empty`（0 件）・`many`（20 件）・`single`（1 件だけ）・`incoming`（移管の受け入れ待ち）・`failed`（保存の失敗）・`conflict`（ほかで先に変わった）・`offline` |
| 幅 | `&view=` の後に、`1280`・`800`・`390` |
| 配色 | `&color=` の後に、`light`・`dark` |
| 言語 | `&lang=` の後に、`ja`・`en` |
| 開く URL | `&url=` の後に、フロントの URL を `encodeURIComponent` した値。前の URL（`/t/acme?item=projects&project=acme-web` など）も渡せる |

モックを直したら、`node docs/nd-factory/mock/project-settings/check.mjs http://127.0.0.1:8000/project-settings/index.html` を打つ（1〜2 分）。幅・配色・言語・場面のどの組でもはみ出さず英語に日本語が残らないこと、よくする操作のアクションの数、前の URL の移る先、足りないものが先に出ること、元に戻せること、失敗と重なり、メンバーに変える操作を出さないことを確認する。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。
