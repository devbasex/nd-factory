# 用語集: 人の判断（`judgment`）

この文書は `docs/nd-factory/glossary.json` から作る。手で直さない。索引は `docs/nd-factory/glossary.md` にある。

承認の依頼・問い・答え・承認資料

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| 承認の依頼 | — | ndf run が承認の工程（設計・本番へのマージ）で止まったときと、オーガナイザーが起票を頼んだときに、人の承認を求めるもの | — | — | `docs/nd-factory/design.md` |
| 問い | — | レーンから人へ出す、承認の依頼でない質問。ndf run は出さないので、画面と API の形だけが残っている | — | — | `docs/nd-factory/design.md` |
| 承認資料 | — | 承認の依頼が添える、承認の判断に要る材料（設計の要約と差分・レビューの結果・リンク）。要約値でバージョンを見分ける | — | — | `docs/nd-factory/design.md` |
| 答えの送達 | — | 確定した答えを、ランナーが ndf run の --approve か --reject で NDF へ渡し終えるまでの流れ。状態は未渡し・渡し中・届いた・失敗。起票の依頼の答えは対象外 | — | — | `docs/nd-factory/detail/decisions.md` |
