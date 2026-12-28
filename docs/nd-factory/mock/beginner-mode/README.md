# ビギナーモードのモック

ビギナーモード。進め方を選ぶ・セットアップ・学ぶ問い・守りと別の道・失敗の説明・設定での切り替えを、通常モードと切り替えて試せる。390 px と PC の幅を切り替えられる。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/beginner-mode/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/beginner-mode/index.html npm run mock:up` で開く。設計は [ビギナーモード](../../beginner-mode.md) にある。文と数は作り物で、AI は呼ばない。

「進め方を選ぶ」から押していくと、セットアップを経て要件の整理まで通せる。上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| モード | `?mode=` の後に、`beginner`・`standard` |
| 場面 | `&scene=` の後に、`choose`・`setup`・`plan`（要件の整理）・`guard`（守り）・`failure`（失敗の説明）・`pr`・`review`（振り返り）・`settings` |
| 幅 | `&view=` の後に、`phone`（390 px）・`pc` |
| 配色 | `&color=` の後に、`light`・`dark` |

モックを直したら、`node docs/nd-factory/mock/beginner-mode/check.mjs http://127.0.0.1:8000/beginner-mode/index.html` を打つ。360・768・1280 px と明暗とモードと場面の組ではみ出さないこと、年齢の条件を始める前に出すこと、セットアップのステップが 1 つずつ開くこと、学ぶ問いが 1 つで答えなくても進めること、守りが両方のモードで止まり別の道で続けられること、設定で確認なしに切り替わることを確認する。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。
