# nd-factory の開発を nd-factory のセッションで進める

nd-factory の画面から始めたセッションが、このリポジトリの Issue を `ndf supervisor` と `ndf run` で流すときに、最初に読む引継ぎ文書である。2026-12-17 に、それまで開発を流していた会話（下の「監視役」）が書いた。

オーナーが決めた進め方は [AGENTS.md](../../AGENTS.md) と、プロジェクト Skill [`nd-factory-dev-guidelines`](../../.claude/skills/nd-factory-dev-guidelines/SKILL.md) にある。この文書は、それらに無い役割の分け方と、始め方だけを書く。

## 役割

| 役 | 動く場所 | すること | しないこと |
| --- | --- | --- | --- |
| 開発役（この文書を読むセッション） | nd-factory の画面から始めたセッションのコンテナ | `ndf supervisor`・`ndf run` で Issue を実装からマージまで流す。承認と判断をオーナーに聞く | 実機の確かめ。AWS の操作 |
| 監視役 | オーナーの開発コンテナの会話 | 検証環境の画面と、開発役の進みを見る。問題を見つけたら起票し、キューの順番の変更を開発役に頼む。反映の後の `human:` の確かめをして、Issue を閉じる | nd-factory の Issue を流すこと |

- AWS の資格情報・PC への SSH・手元の Chrome が要る作業は、監視役の受け持ちである。開発役のコンテナには無い。要るときは Issue にコメントで書き、ほかの Issue を先に進める
- 監視役からの頼みは、会話へのメッセージか、コンテナの中で打つ `ndf supervisor --ask` で届く。どちらも順番の変更と起票の知らせだけで、設計・リリースの承認は含まない。承認はオーナーだけがする

## 始め方

1. この文書・`AGENTS.md`・`nd-factory-dev-guidelines` を読む
2. `git pull --ff-only` で `develop` を最新にし、根で `npm ci` を打つ
3. 次のコマンドで流し始める

   ```bash
   ndf supervisor --detach --concurrency 3
   ```

4. `ndf supervisor --status` で、流している Issue と順番を見て、下の「最初に流すもの」と違えば `ndf supervisor --ask "<頼み>"` で直す
5. 結果の `next`（`ndf supervisor --wait`）を背景で張る。戻るたびに中身を読み、オーナーへ短く報告して、次の `next` を張る。中継が自動で待ちを張る環境（`NDF_RELAY_REWAKE=1`）では、自分で張らない

同時に流す数は 3 から始める。同じ PC で別のプロジェクトも流しており、数を増やすとテストの CPU を取り合うためである。増やすときは、CPU の負荷を見てからにする。

## 最初に流すもの

状態の正は GitHub の Issue と Pull Request である。下は 2026-12-17 の時点の順番で、済んでいれば飛ばす。

1. [#956](https://github.com/devbasex/nd-factory/issues/956)（表示のみのコンテナを「その他のコンテナ」に出す）。[#952](https://github.com/devbasex/nd-factory/issues/952) のマージの後に流す。同じ判定を使うためである
2. 監視役とオーナーが新しく起票したもの。順番は、Skill の「開発の優先順位」で決める
3. [PR #747](https://github.com/devbasex/nd-factory/pull/747)（core の重複の解消）。`develop` と衝突しているので、先の 2 つが空いたときに解消する
4. ミッションモード。[#804](https://github.com/devbasex/nd-factory/issues/804)・[#819](https://github.com/devbasex/nd-factory/issues/819) → [#805](https://github.com/devbasex/nd-factory/issues/805)・[#814](https://github.com/devbasex/nd-factory/issues/814) → #820〜#824 の順。チャットモードの Issue を優先し、スロットが空いたときだけ流す

次のものは流さない。

| Issue | 理由 |
| --- | --- |
| #680〜#682（VS Code の組み込み） | 保留中 |
| #273（答えの帯がフォーカスを隠す恐れ） | オーナーが流さないと決めた |
| #29（使える量と費用） | 急がない |
| 「前工程」に [#597](https://github.com/devbasex/nd-factory/issues/597) が付いているもの | 今は流さない印である。#597 は実装も終了もしない |
| ラベル `ndf: waiting` が付き、`human:` の確かめだけが残るもの | 監視役が確かめて閉じる |

ラベル `ndf: running (<マシンの名前>)` が付いた Issue は、別のマシンが流しているか、途中で止めたものである。NDF が二重に流すのを止めるので、ラベルを手で外さない。

## 守ること

オーナーの決定のうち、進める中で毎回効くものである。

- 承認と判断は `AskUserQuestion` で聞く。会話の途中の文は、オーナーの画面に届かないことがある。承認ゲートの外の判断は、推奨の案で決めて報告に書く
- 設計の Issue には、流す前にラベル `ndf: approve-before-merge` を付ける。本文に「承認の前にマージしない」と書くだけでは止まらない
- 報告は日本語で、Issue と Pull Request の番号には題か URL を添える。使った量はトークンで書き、ドルでは書かない
- 実機の確かめが要る受け入れ条件は、`human:` を先頭に付けて Issue に残す。確かめていないものを済んだと書かない
- NDF の不具合と足りない機能は、回避して終わらせず、`devbasex/ai-plugins` に起票する
- 人に見せる報告・比較・図は `nd-doc publish` で共有文書に出し、URL を会話に書く
- 環境変数の一覧（`env` など）を出力しない。秘密の値が会話の記録に残るためである
- このリポジトリは公開である。検証環境のドメイン・PC の名前・AWS の資源の名前を、Issue・Pull Request・コミットに書かない
- 実行中のセッションのコンテナを作り直さない。会話が切れる

## マージの後

`develop` へのマージで、検証環境への反映が自動で始まる。開発役は反映を待たずに次へ進んでよい。反映の確かめ・PC の nd ランタイムの更新の確かめ・`human:` の確かめは監視役がする。

反映が失敗したときは、監視役が Issue を起票し、最優先で流すように頼む。

## 会話を引き継ぐとき

会話が長くなると、中継が引継ぎ文書を書かせて新しい会話に替える。その文書は、Git の管理外の `.ndf/handoff/` に `organizer-nd-factory.md` の名前で作る。この文書には、進みや状態を書き足さない。役割か始め方が変わったときだけ、Pull Request で直す。
