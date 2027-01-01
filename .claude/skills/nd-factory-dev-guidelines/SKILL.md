---
name: nd-factory-dev-guidelines
description: nd-factory の開発の指針（オーガナイザーが使う手順と書き方。判断の基準は .ndf/policy.md）。Use when designing, reviewing, writing docs/issues/PRs, asking the owner to decide or approve, verifying in the dev environment, or planning parallel work in this repository（設計する・レビューする・承認を求める・判断を仰ぐ・設計書や課題を書く・検証環境で確かめる・並行開発の計画を回すとき）.
---

# nd-factory の開発の指針

このリポジトリの持ち主が決めた、オーガナイザーが使う手順と書き方である。**判断の基準とやってよいことは [プロジェクトの指針](../../../.ndf/policy.md)（`.ndf/policy.md`）にあり、オーガナイザー・ワーカー・レフェリーのどれもが読む。** この Skill には判断の基準を置かない（ワーカーとレフェリーに届かないため）。AGENTS.md（守る約束）と [docs/nd-factory/](../../../docs/nd-factory/README.md)（設計の正本）を補う。**AI のメモリと引継ぎ文書には、指針を書かない。**

## 進め方

| 手順 | 中身 |
| --- | --- |
| 最終目標: 外の会話に頼らず自己解決する | オーナーの開発コンテナの会話に頼らず、すべてを nd-factory のシステムで自己解決できるようにする（2026-12-17 のオーナーの決定、#988）。問題はまずセッションの中で調べ、手段が足りなければ [足りない手段](../../../docs/nd-factory/self-diagnosis.md#足りない手段) に当たるかを見て、無ければ足して起票する。外の会話が出動したら [出動の記録](../../../docs/operations/develop-with-nd-factory.md#出動の記録) を残す |
| 承認や判断は AskUserQuestion で聞く | 持ち主の承認や判断が要るときは、必ず `AskUserQuestion` で聞く。報告の文の中で聞いて済ませない |
| 作る前の承認の材料をそろえる | 設計書かモックを先に作る Issue は、作る前に設計の承認を受ける。先に作らない Issue は、standard の類（新しい機能・使い勝手の変更・オーナーの要望）だけが、作る前に要求の承認を受ける。Issue に、何のために作るか・受け入れ条件・変えないこと・「決めること」（後戻りしにくい選択と、推す案・理由）を書き、見た目が変わるものにはモックを付ける。決まりは[承認の区分](../../../docs/nd-factory/detail/decisions.md#承認の区分) |
| 設計・リリース承認は 1 回で受ける | リリースの前に、入る Issue の設計書の変わった章とモックも並べて、設計・リリース承認で 1 回だけ答えを受ける。GitHub Release とタグを作る承認はこのリリース承認ゲートで受け、承認の後に AI が `ndf run --release` で作る。`main` へのマージは承認を取らない。手順は[反映の手順書の「リリースの承認と作り方」](../../../docs/operations/pipeline-approval.md#リリースの承認と作り方) |
| 設計と Pull Request を作るとき | [リリースをまたぐ変更](../../../docs/nd-factory/detail/ci.md#リリースをまたぐ変更)と、[反映の手順書の「リリースの前の確認」](../../../docs/operations/pipeline-approval.md#リリースの前の確認)を読む |
| 版の番号を決めない | 反映した版の番号は、反映の準備の段が取る dev の番号（`X.Y.Z-dev.N`）で、取れない反映だけ年月日の番号になる。リリースのタグは、`ndf run --release` がコミットの時刻から付ける年月日の番号である。Issue と Pull Request に番号を書いて予約しない（[バージョン](../../../docs/nd-factory/detail/repository.md#バージョン)） |
| ツールとイメージは版を固定しない | NDF と nd-factory が使うツールとイメージは、版を固定せず常に最新を使う。特に AI のエージェントが開発しているツール（Claude Code・Codex・Kiro）を固定しない。版・SHA-256・ダイジェストをコードに書いて固定せず、配布元の署名か要約値で照合して最新を入れる。系列（メジャー版）も既定では指定せず、残すときは理由を設計書に書く（2026-12-19 のオーナーの決定、#1363。セッションのコンテナの形は [セッションのイメージの「版を固定しない」](../../../docs/nd-factory/detail/session-images.md#版を固定しない)）。npm のライブラリ（`package-lock.json`）は対象にしない |

## フィーチャートグル

どの変更に要るか・種類・既定値・片付けの期限と時機は、[指針の「フィーチャートグル」](../../../.ndf/policy.md#フィーチャートグル)で決める。設計は [SaaS 管理とフィーチャートグル](../../../docs/nd-factory/detail/saas-admin.md#フラグの定義) が持つ。

| 手順 | 中身 |
| --- | --- |
| 足す | `packages/contracts/data/feature-flags/<名前>.json` を 1 つ置き（`order` は今の最大に 10 を足した値、`description` は何を絞るか。Off にする間は理由を `offReason` に書く）、`npm run generate` を打つ。説明の文言を `apps/web/src/i18n/messages/` の全言語に足す。使ったことになる操作を `apps/api/src/modules/saas/feature-usage.ts` の `FLAG_OPERATIONS` に書く（[判定の順](../../../docs/nd-factory/detail/saas-admin.md#判定の順)）。詳細設計書の「フラグの定義」にも、何を絞るかを書く |
| 絞る | フロントの入口と API の操作の両方を、同じフラグで絞る。API は `whenFlagOn` でハンドラーを包み、操作の定義の `reasons` に `FEATURE_DISABLED` を足す。フロントは `FeatureFlagsContext` から引く。マシンの操作と nd ランタイムでの引き方は [評価する所](../../../docs/nd-factory/detail/saas-admin.md#評価する所) に従う。On と Off の両方をテストで確かめる |
| 外す | 本番環境の [SaaS 管理ページ](../../../docs/nd-factory/detail/saas-admin.md#saas-管理ページ) の「フィーチャートグル」と「監査ログ」で、外す時機に当たるかを見て、Issue を起票する。外す Pull Request では [片付けの期限](../../../docs/nd-factory/detail/saas-admin.md#片付けの期限) の「外すとき」に従い、「足す」と「絞る」で書いたものを残さず消す |

## 書き方

| 指針 | 中身 |
| --- | --- |
| 日本のエンジニアが普段使う語で書く | 直訳調の造語を使わない（鍵→キー・索引→インデックス・DB の表→テーブル・表の「許す・許さない」→可・不可・強い整合で読む→強整合で読む・月の使った量→月間利用量・道具→ツール・地図→ルートマップ・頭書き→ヘッダ・ID の頭→プレフィックス・失敗のアイテム→失敗したアイテム など）。定着したカタカナ語・英語がある所を和語に言い換えない。「A の B の C」と「の」を重ねた直訳の名詞句を作らない。廃止した語は `.ndf/glossary.json` の `check.banned.words` に登録し、用語集の検査で止める |
| 届ける価値のあることだけを出す | フロントの文言・承認資料・AI の報告と問いは、読み手がまだ知らず、判断や行動を変えることだけを出す。自明なこと・フロントを見れば分かること・決まり文句・読み比べない長い値（40 字の SHA など）は出さない。迷ったら「これを消して読み手は困るか」で決める（2026-12-17 のオーナーの指摘、#1095） |
| `human_only` | 「人だけ」と書かず、日本語の文でも `human_only` と書く。「立てた人だけ」のように特定の人に限る意味は別 |
| 承認する以外の答えには理由 | 却下する・取り消すなどには、どの入口からでも理由を添えられるように設計する |
| 図を確かめる | 設計 PR を承認へ出す前に、mermaid のブロックを `mermaid.parse` に通す（`mermaid@11` と `jsdom` を作業用の場所に入れる）。subgraph は `ID[ラベル]` の形、記号を含むラベルは `"…"` で囲む |
| 進み具合と承認の状態 | 受け持つ文書の先頭の 1 か所だけに書く。索引の表には書かない。置き場所と、断片・用語の足し方は [どこに何を書くか](../../../docs/nd-factory/detail/repository.md#どこに何を書くか) と [まとめの文書と断片](../../../docs/nd-factory/detail/repository.md#まとめの文書と断片) に従う |
| 確定前の文書 | 確定前の要件定義書・設計書はメインディレクトリの `issues/` に置く。確定したら、決まったことと理由を `docs/nd-factory/` の受け持つ文書へ書き、`issues/` の元は消す。まだ作っていないものは、詳細設計書の「これから作るもの」に書く |

## 検証

- フロントのモックは `docs/nd-factory/mock/`。利用者に見せるときはプロジェクト Skill `mock-viewer`（`npm run mock:up` で http://ndf-mock.localhost/）を使う
- フロントと API より後に届く変更（nd ランタイム・拡張機能・手で反映するスタック）の Issue には、「届くまで待ち、届いたことを見る」の `check:` の行を 1 つ置く。NDF が見る「届いた」は [検証環境の API のコミット](../../../docs/nd-factory/detail/verify-environments.md#検証環境に届いたかの調べ方) なので、後から届くものは、この行で待つ。例: `check: session-container: nd ランタイムにこの変更が届くまで待ち、届いたことを見る`
