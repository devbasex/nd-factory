# 用語集: プロジェクト（`project`）

この文書は `docs/nd-factory/glossary.json` から作る。手で直さない。索引は `docs/nd-factory/glossary.md` にある。

プロジェクト・リポジトリ・割り当て

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| プロジェクト | — | 主リポジトリ 1 つとサブリポジトリ 0 以上の集まり。1 つのチームに割り当てる | — | — | `docs/nd-factory/design.md` |
| プロジェクトの割り当て | — | プロジェクトを見られるチームを決める関係。作る・変える・外すのは `human_only`（P2） | — | — | `docs/nd-factory/design.md` |
| 永久にアーカイブ | — | プロジェクトの今の割り当てを外し、どのチームからも見えなくする操作。プロジェクトとセッションの記録は消さずに残すが、元に戻す操作は無い。動いているセッションがある間はできない | プロジェクトを閉じる | — | `docs/nd-factory/detail/users-and-teams.md` |
| GitHub App の導入 | — | GitHub の組織か個人のアカウントに nd-factory の GitHub App をインストールしたもの。チームのオーナーが接続すると、その人が読めることを確認して許可したリポジトリを、チームのプロジェクトへ登録できる。同じ導入を複数のチームが接続できる。画面では「GitHub App のインストール先」と出す | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| GitHub App 連携 | — | チームの設定の項目と、プロジェクトの作成の画面の見出しで、GitHub App をインストールし（「GitHub App インストール」）、インストール済みの App に接続して（「GitHub App に接続」）、チームで使うリポジトリを選ぶ機能。設計の文書の「GitHub App を結ぶ」「GitHub との接続」に当たる | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| 文書ビューア | — | プロジェクトのリポジトリにある仕様書・設計書（Markdown と HTML）を、GitHub App の導入で読み、nd-factory の画面に出す機能 | — | — | `docs/nd-factory/detail/documents.md` |
| 文書の置き場 | — | 文書ビューアが文書を探す、リポジトリの中のディレクトリ。リポジトリごとに持ち主が決め、既定は docs | — | — | `docs/nd-factory/detail/documents.md` |
| 文書の版 | — | 文書ビューアで読むコミット。ブランチ・タグ・Pull Request・コミットのどれかで指し、読み始めたときのコミットに決まる | — | — | `docs/nd-factory/detail/documents.md` |
