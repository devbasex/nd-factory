# アクションを減らすのモック

設定・セットアップ・会話の主な作業を、今と直した後で並べ、アクションの数と順を番号で示したもの。390 px と PC の幅を切り替えられる。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/fewer-actions/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/fewer-actions/index.html npm run mock:up` で開く。[アクションを減らす](../../fewer-actions.md) の設計の、今と直した後を並べて比べられる。

上端の帯で、作業・幅・配色を選ぶ。URL の末尾（`?task=secret&view=pc` など）でも指せる。青い番号は押す順で、実際のフロントには出さない。フロントは流れを見せるための略図で、直す前のフロントの実物は `fewer-actions/now/` の写しを見る。

モックか設計書の表を直したら、`node docs/nd-factory/mock/fewer-actions/check.mjs http://127.0.0.1:8000/fewer-actions/index.html` を打つ。設計書の表の数が、数えた記録（直す前の `counts.json` と、直した後の `counts-after.json`）とモックに合うことと、360〜2120 px と明暗ではみ出さないことを確認する。
