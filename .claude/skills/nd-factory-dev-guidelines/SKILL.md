---
name: nd-factory-dev-guidelines
description: nd-factory の開発の指針（オーガナイザーが使う手順と書き方。判断の基準は .ndf/policy.md）。Use when designing, reviewing, writing docs/issues/PRs, asking the owner to decide or approve, verifying in the dev environment, or planning parallel work in this repository（設計する・レビューする・承認を求める・判断を仰ぐ・設計書や課題を書く・検証環境で確かめる・並行開発の計画を回すとき）.
---

# nd-factory の開発の指針

このリポジトリの持ち主が決めた、オーガナイザーが使う手順と書き方である。**判断の基準とやってよいことは [プロジェクトの指針](../../../.ndf/policy.md)（`.ndf/policy.md`）にあり、オーガナイザー・ワーカー・レフェリーのどれもが読む。** この Skill には判断の基準を置かない（ワーカーとレフェリーに届かないため）。AGENTS.md（守る約束）と [docs/nd-factory/](../../../docs/nd-factory/README.md)（設計の正本）を補う。**AI のメモリと引継ぎ文書には、指針を書かない。**

## 進め方

| 手順 | 中身 |
| --- | --- |
| 承認や判断は AskUserQuestion で聞く | 持ち主の承認や判断が要るときは、必ず `AskUserQuestion` で聞く。報告の文の中で聞いて済ませない |
| リリースの承認は会話で受ける | `main` へのマージの承認は `AskUserQuestion`（リリース承認ゲート）で受け、承認の後に AI がマージする。手順は[反映の手順書の「main へのマージの承認とマージ」](../../../docs/operations/pipeline-approval.md#main-へのマージの承認とマージ) |
| 設計と Pull Request を作るとき | [反映の手順書の「main へのマージの前の確認」](../../../docs/operations/pipeline-approval.md#main-へのマージの前の確認)を読む |
| ツールとイメージは版を固定しない | NDF と nd-factory が使うツールとイメージは、版を固定せず常に最新を使う。特に AI のエージェントが開発しているツール（Claude Code・Codex・Kiro）を固定しない。版・SHA-256・ダイジェストをコードに書いて固定せず、配布元の署名か要約値で照合して最新を入れる。系列（メジャー版）も既定では指定せず、残すときは理由を設計書に書く（2026-12-19 のオーナーの決定、#1363。セッションのコンテナの形は [セッションのイメージの「版を固定しない」](../../../docs/nd-factory/detail/session-images.md#版を固定しない)）。npm のライブラリ（`package-lock.json`）は対象にしない |

## 書き方

| 指針 | 中身 |
| --- | --- |
| 日本のエンジニアが普段使う語で書く | 直訳調の造語を使わない（鍵→キー・索引→インデックス・DB の表→テーブル・表の「許す・許さない」→可・不可・強い整合で読む→強整合で読む・月の使った量→月間利用量・道具→ツール・地図→画面マップ/ルートマップ・頭書き→ヘッダ・ID の頭→プレフィックス・失敗のアイテム→失敗したアイテム など）。定着したカタカナ語・英語がある所を和語に言い換えない。「A の B の C」と「の」を重ねた直訳の名詞句を作らない。廃止した語は `.ndf/glossary.json` の `check.banned.words` に登録し、用語集の検査で止める |
| 届ける価値のあることだけを出す | 画面の文言・承認資料・AI の報告と問いは、読み手がまだ知らず、判断や行動を変えることだけを出す。自明なこと・画面を見れば分かること・決まり文句・読み比べない長い値（40 字の SHA など）は出さない。迷ったら「これを消して読み手は困るか」で決める（2026-12-17 のオーナーの指摘、#1095） |
| `human_only` | 「人だけ」と書かず、日本語の文でも `human_only` と書く。「立てた人だけ」のように特定の人に限る意味は別 |
| 承認する以外の答えには理由 | 却下する・取り消すなどには、どの入口からでも理由を添えられるように設計する |
| 図を確かめる | 設計 PR を承認へ出す前に、mermaid のブロックを `mermaid.parse` に通す（`mermaid@11` と `jsdom` を作業用の場所に入れる）。subgraph は `ID[ラベル]` の形、記号を含むラベルは `"…"` で囲む |
| 進み具合と承認の状態 | 受け持つ文書の先頭の 1 か所だけに書く。索引の表には書かない。置き場所と、断片・用語の足し方は [どこに何を書くか](../../../docs/nd-factory/detail/repository.md#どこに何を書くか) と [まとめの文書と断片](../../../docs/nd-factory/detail/repository.md#まとめの文書と断片) に従う |
| まとめの文書の組み立て | 版上げの前に、`develop` から `assemble/` で始まるブランチを切って `ndf records docs build` を打ち、組み立ての Pull Request を出す。版上げの Pull Request に自動で入るようになるまでの手順である（[#1838](https://github.com/devbasex/nd-factory/issues/1838)） |
| 確定前の文書 | 確定前の要件定義書・設計書はメインディレクトリの `issues/` に置く。確定したら、決まったことと理由を `docs/nd-factory/` の受け持つ文書へ書き、`issues/` の元は消す。まだ作っていないものは、詳細設計書の「これから作るもの」に書く |

## 検証

- 画面のモックは `docs/nd-factory/mock/`。利用者に見せるときはプロジェクト Skill `mock-viewer`（`npm run mock:up` で http://ndf-mock.localhost/）を使う
