# 用語集: 人の判断（`judgment`）

この文書は `docs/nd-factory/glossary.json` から作る。手で直さない。索引は `docs/nd-factory/glossary.md` にある。

承認の依頼・答え・承認資料

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| 承認の依頼 | — | ndf run が承認の工程（設計・本番へのマージ）で止まったときと、オーガナイザーが起票を頼んだときに、人の承認を求めるもの | — | — | `docs/nd-factory/design.md` |
| 承認資料 | — | 承認の依頼が添える、承認の判断に要る材料（設計の要約と差分・レビューの結果・リンク）。要約値でバージョンを見分ける | — | — | `docs/nd-factory/design.md` |
| 決まった形の答え | — | スーパーバイザーが待つ Issue とリリースの PR の承認への答えを、文でなく、承認の対象と画面が見せた承認資料の先頭のコミットを持つコマンド（`ndf supervisor --approve`・`--reject`）で渡すもの。NDF は判断の AI を通さずに今の待ちと突き合わせる | — | — | `docs/nd-factory/detail/decisions.md` |
| 答えの送達 | — | 確定した答えを、ランナーが ndf run の --approve か --reject で NDF へ渡し終えるまでの流れ。状態は未渡し・渡し中・届いた・失敗。起票の依頼の答えは対象外 | — | — | `docs/nd-factory/detail/decisions.md` |
| 却下 | — | 承認の依頼に、理由を添えて承認しないと答えること。API の値は `request_changes` のまま変えない | 差し戻し、差し戻す | — | `docs/nd-factory/detail/decisions.md` |
| リリースの確認 | — | スーパーバイザーが、バージョンを出すかを決める前に止まって求める承認。利用者への影響・バージョンの理由・含まれる PR を資料に添え、承認と同じ操作で答える | — | — | `docs/nd-factory/detail/decisions.md` |
| リリースの PR のマージの承認 | — | バージョンを出すと決まった後、スーパーバイザーがリリースの PR（NDF の言う版上げの PR）を本番へマージする前に止まって求める承認。バージョンを出すかを決めるリリースの確認とは別の区分で、資料にバージョン・含まれる PR・マージ先を添える | — | — | `docs/nd-factory/detail/decisions.md` |
| 承認カード | — | 会話の中に残す承認の依頼の行。区分と題、承認資料を開くリンク、「承認待ち・問い合わせ」で答えるリンクを持つ | — | — | `docs/nd-factory/detail/decisions.md` |
| 判断資料 | — | `ndf ask` の質問が添える材料。概要・選択肢の比較・根拠からなる。承認の依頼が添える「承認資料」とは分ける | — | — | `docs/nd-factory/detail/decisions.md` |
| 質問のカード | — | 会話の中に出す質問。標準の質問（AskUserQuestion）では問いと選択肢と答えの欄を持ち、`ndf ask` の質問では、判断資料と「承認待ち・問い合わせ」へのリンクを持つ 1 行にする | — | — | `docs/nd-factory/detail/decisions.md` |
| 回答 | — | `ndf ask` の質問への答え。選択肢の名前か文（どちらかは要る）で、答えの語は `reply`。マージとリリースの承認の代わりにはならない | — | — | `docs/nd-factory/detail/decisions.md` |
| 検証依頼 | — | 人にしかできない確認（本人のログイン・本人だけが持つ権限での操作）を、NDF の `ndf ask` が決まった書式（対象・目的・理由・時間と影響・準備・手順・戻し方）で頼むもの。「承認待ち・問い合わせ」に質問と同じく並び、期待どおり・期待と違う・できない（後でを含む）で答える。NDF の文書では「検証リクエスト」と呼ぶ | — | — | `docs/nd-factory/detail/decisions.md` |
| 急ぎの判断 | — | 人の答えを待つもののうち、期限があるか、そのキューにほかに進められる Issue が 1 つも無いもの。ほかは、まとめて答えればよいものとして扱う | — | — | `docs/nd-factory/mission-mode.md` |
