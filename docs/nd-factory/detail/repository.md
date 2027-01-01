---
covers:
  - "AGENTS.md"
  - "LICENSE"
  - "SECURITY.md"
  - ".gitignore"
  - ".ndf/.gitignore"
  - ".ndf/glossary.json"
  - ".ndf/mvv.json"
  - ".ndf/mvv.md"
  - ".ndf/pace.json"
  - ".ndf/policy.md"
  - ".ndf/project.json"
  - ".ndf/release.json"
  - ".ndf/resources.json"
  - ".ndf/review.json"
  - ".ndf/runtimes.json"
  - ".ndf/upgrades.json"
  - ".ndf/worktree.json"
  - ".claude/skills/nd-factory-dev-guidelines/**"
---
# リポジトリの決まりと NDF の設定

nd-factory 自体を開発する人と AI が、何に従うかを置く。動くコードは持たない。判断の基準（MVV）・約束・指針・オーガナイザーの Skill・NDF への設定の 5 つに分かれる。リポジトリの全体に共通する [バージョン](#バージョン) の決め方もここに書く。

## モジュールの構成

| まとまり | 場所 | 責務 |
| --- | --- | --- |
| 約束 | `AGENTS.md` | 置き場・反映の経路・秘密を置かない決まり。AI が毎回読む |
| 判断の基準 | `.ndf/mvv.md`・`.ndf/mvv.json` | 何を大事にするか、人の承認が要る操作は何か |
| 指針 | `.ndf/policy.md`（プロジェクトの指針） | 繰り返し当たる判断の基準とやってよいこと。NDF がオーガナイザー・ワーカー・レフェリーに渡す。MVV より下に立ち、コードの書き方は持たない |
| オーガナイザーの Skill | `.claude/skills/nd-factory-dev-guidelines/` | オーガナイザーが使う手順と文書の書き方。判断の基準は置かない |
| NDF への設定 | `.ndf/` の JSON | テストの打ち方・レビューの観点・並列のときの検査・作業場所の用意・[マージで作り直すファイル](#マージで作り直すファイル)・[マージの後に確かめる環境](verify-environments.md#マージの後に確かめる環境)・リリースの前に待つ検査・[負債の測定から外す生成物](session-scripts.md#コンテナの中の手順の組み立て)・オーガナイザーの目録に足す手段・サブリポジトリごとの巡回・[文書の巡回が読む目次](../help.md#巡回)。`.ndf/upgrades.json` は、NDF の新しいバージョンの設定の項目のどれに対応し終えたかの記録で、NDF が書く |
| 公開の取り決め | `LICENSE`・`SECURITY.md` | 使ってよい条件と、脆弱性の知らせ方 |

## どこに何を書くか

| 書くこと | 場所 |
| --- | --- |
| 破ってはいけない約束 | `AGENTS.md` |
| 迷ったときの判断の軸 | `.ndf/mvv.md` |
| 繰り返し当たる判断の基準とやってよいこと | `.ndf/policy.md` |
| サブリポジトリごとの巡回の種類と頻度 | `.ndf/settings.json` の `queue.sub_patrols`。NDF が読む値はここにだけ置く。どのサブリポジトリをどうするかの判断は [指針の「進め方」](../../../.ndf/policy.md#進め方)、値の効き方は [プロジェクトの設定の写し](session-claude.md#プロジェクトの設定の写し) にある |
| nd-factory の文書の巡回が読む目次の場所 | `.ndf/project.json` の `workflow.doc_patrol`。載せる文書は `docs/nd-factory/help.json` に足す。始まる契機と、頻度を設定に書かない判断は [ヘルプの「巡回」](../help.md#巡回) にある |
| 同じマシンで同時に流す静的解析の本数 | `.ndf/resources.json` の `lint_slots`。型検査だけを 1 本までにする理由は [決めたことと理由](#決めたことと理由) にある |
| オーガナイザーの手順と書き方 | オーガナイザーの Skill |
| 今の nd-factory の姿と理由 | この一式（`docs/nd-factory/`） |
| コードを読めば分かる動き（部品ごとの役割・ページの並び・状態ごとの文言・テストの一覧） | 書かない。コード・契約・テストを正本とする。詳細設計書には、読める人・残す期間・費用と権限・外の仕様と実測・決めたことと採らなかった案の理由・まだ作っていないものを書く。「モジュールの構成」の表は、場所の全部の一覧ではない。受け持つファイルは先頭の `covers:` にある |
| 確定前の要件と設計 | `issues/`。確定したら、決まったことと理由をこの一式へ写し、元を消す |
| まだ作っていないものの設計 | 受け持つ詳細設計書の「これから作るもの」。受け持つコードが 1 つも無い機能の置き場所は [文書の入口](../README.md#機能の一覧) にある |
| 何をどの順で作るか、並行開発をどう流すか | 一式の [実装計画](../plan.md)。指針と Skill は順番を持たず、ここを指す |
| 開発中の問題を調べるのに足りない手段と、それを作る順番 | [開発中の問題を nd-factory の中だけで調べて直す](../self-diagnosis.md)。出動の記録の書き方は [引継ぎ文書](../../operations/develop-with-nd-factory.md#出動の記録) |
| 進み具合と、承認を受けたか | 受け持つ文書の先頭の 1 か所だけ。詳細設計書にまだ無い部分は「これから作るもの」に書く。索引の表（[文書の入口](../README.md)・[設計書の主題ごとの設計](../design.md#主題ごとの設計)・[モックの一覧](../mock/README.md)）には書かない |
| モックの中身・見方・今の扱い | モックごとの `docs/nd-factory/mock/<モック>/README.md` |
| 用語 | 新しい語は 1 語 1 ファイルで `docs/nd-factory/glossary/terms/<語>.json`（中身は `glossary.json` の `terms` の 1 件と同じ形）。前からある語は `docs/nd-factory/glossary.json` にあり、直すときはそこを直す。場所は `.ndf/glossary.json` が指し、NDF が 2 つを合わせて読む |

AI の記憶や引継ぎの文書には、指針を書かない。1 人の AI だけが知っている決まりは、次の AI に届かないためである。

## まとめの文書と断片

多くの Pull Request が変える文書は、断片に分けて置く。ふだんの Pull Request は断片（用語集は 1 語 1 ファイルのもとのデータ）だけを変え、まとめの文書は Git に置かず、文書サイトの公開のときに組み立てる。並行する Pull Request が同じファイルを変えないので、衝突しない。`.ndf/project.json` の `workflow.assembled_docs` を `untracked` にして、NDF のこの形を使う。

| まとめの文書（Git に置かない） | 断片（ふだん変える） |
| --- | --- |
| `docs/nd-factory/README.md`・`docs/nd-factory/design.md`・`docs/nd-factory/disk-space.md`・`docs/nd-factory/local-browser.md`・`docs/nd-factory/mission-freedom.md`・`docs/nd-factory/panel-layout.md`・`docs/nd-factory/requirements.md`・`docs/nd-factory/mock/README.md` | `docs/nd-factory/fragments/<文書のパス>/<順番>[-<名前>].md` |
| `docs/nd-factory/detail/` の `machines.md`・`machine-setup.md`・`local-conversation.md`・`web-screens.md`・`web-settings.md`・`web-panels.md`・`web-routes.md`・`web-navigation.md`・`web-foundation.md`・`web-ui.md`・`system-messages.md`・`decisions.md`・`contracts.md`・`web-data.md`・`machine-security.md`・`secrets.md`・`storage-reserve.md`・`session-containers.md`・`work-repository.md`・`api.md`・`panel-layout.md`・`app-stack.md`・`saas-admin.md`・`runtime-update.md`・`browser-card.md`・`ci.md`・`session-editor.md`・`session-queues.md` | `docs/nd-factory/fragments/detail/<文書>/<順番>[-<名前>].md`。`covers:` は先頭の断片にある |
| 用語集の文書（`docs/nd-factory/glossary.md`・`docs/nd-factory/glossary/*.md`） | 新しい語と改名した語は `docs/nd-factory/glossary/terms/<語>.json`。`docs/nd-factory/glossary.json` は、今ある語を直す・消すときだけ変える |

- 断片は、段落・見出し・コードブロック・表の 1 行・箇条書きの 1 項目のどれか 1 つである。順番の数の昇順に並べ、同じ数の中は名前の順に並べる
- **書き足すときは、既存の断片に行を足さず、前後の順番の間の数で `<順番>-<Issue の番号>.md` を足す**。直す・消すときは、その断片を直す・消す
- **索引の表の行は、1 つの表のどの行も同じ順番の数にし、名前を先頭のリンクのパスから付ける**（`detail/api.md` なら `<順番>-detail-api.md`。`/` と `#` は `-` にする）。並びはパスの順に決まり、2 本の Pull Request が同じ所に足しても崩れない
- 文書を足したら、題と概要をその文書に書き、`fragments/README/` に索引の行を足す。主題ごとの設計なら `fragments/design/` にも、モックなら `fragments/mock/README/` にも足す
- **設計の Pull Request は、設計書・モック・新しい断片・新しい語のファイルだけを足す**。承認を待つ間に `main` が進んでも、同じファイルを変えないので、衝突を解かずにマージできる
- **断片に分けるのは、並行する Pull Request がよく変える文書である**。分けていない文書は、並行する Pull Request が同じファイルを変えて衝突するためである。目安は、2 週間で 100 回以上変わった、7 日に 30 本以上の Pull Request が変えた、`ndf run` が 3 件以上の Issue で衝突した、取り込みのマージを `git merge-tree` で再現すると衝突の多いファイルに並ぶ、のどれかに当たることである。変わった回数が目安に届かなくても、同じ所を変える Pull Request が重なる文書は衝突するので、再現した結果も見る。当たる文書は `ndf records docs split <文書>` で分け、上の表と `.gitignore` に足す
- **まとめの文書は `.gitignore` に挙げ、GitHub Pages へ公開する前にその場で組み立てる**（[文書の公開](ci.md#文書の公開)）。手元で読むときは `ndf records docs build` と `ndf records glossary render` を打つ。Git が追わないので、戻す手間は無い。まとめの文書へのリンクは、文書サイトと手元では開けるが、GitHub の上では開けない
- 組み立てた文書を CI がマージの後にコミットする案は採らない。ルールセットを迂回する書き込みの権限が要る
- 断片に分ける前に作った Pull Request が、まとめの文書を変えていたら、NDF の `ndf run` がマージ先のマージで、まとめの文書への変更を断片へ移す

まとめの文書を Git に足した Pull Request と、`glossary.json` へ新しい語を足した Pull Request は、CI の `check` が `tools/checks/src/assembled-docs.ts` で落とす。今ある語を直す・消すだけなら落とさない。落ちたときに出るものは [CI の異常系](ci.md#異常系) にある。まとめの文書は、基点に断片がある文書と、基点の `.ndf/glossary.json` の `document` が指す用語集の文書である。

作り直しだけで解ける生成物の衝突は、[マージで作り直すファイル](#マージで作り直すファイル) のとおり NDF が解く。

## 文書の画像

画像は、1 度コミットすると履歴に残り続け、消しても clone の大きさは減らない。`docs/` に画像を足すか撮り直すときは、次の 3 つに従う。

- **可逆の WebP（`.webp`）で置く**。画素は変わらず、フロントの写しでは PNG の 3 分の 1 ほどの大きさになる。Playwright の `screenshot` は、`path` の拡張子を `.webp` にすれば可逆の WebP で撮る。PNG しか撮れないツールの画像は `uv run --no-project --with pillow python -c 'import sys; from PIL import Image; Image.open(sys.argv[1]).save(sys.argv[2], lossless=True, method=6)' 元.png 先.webp` で替え、元の PNG はコミットしない
- **同じ画像を 2 か所に置かない**。マニュアルとテスト手順書とモックが同じページを見せるときは、`manual/images/` の 1 枚を相対パスで指す
- **どの文書からも指さない画像を置かない**。モックや確かめのために撮っただけの画像は、コミットしない

初めの 2 つは、CI の `check` が `tools/checks/src/docs-images.ts` で落とす（落ちたときの扱いは [CI の異常系](ci.md#異常系)）。見るのは Pull Request が足したか中身を変えた画像だけで、前からある PNG は撮り直すときに WebP に替える。Chrome ウェブストアへ出す画像（`docs/operations/browser-extension-store/`）は、ストアが WebP を受け取らないので外す。

手元の `npm run check` も同じ検査を打つ。`origin/main` との分岐点と、コミットの前のものを含む今のファイルを比べ、CI と同じ文で落とす。`origin/main` との分岐点が引けないとき（取っていない・浅い clone など）は、確かめられなかったことを出して通す。手元の事情でほかの検査まで止めないためで、Pull Request では CI が確かめる。

3 つ目は機械で確かめない。画像を足すときも外すときも、ファイル名で検索して参照を確かめる。

## バージョン

反映のパイプラインがある設置では、フロントと API・nd ランタイムは **dev の番号**（`X.Y.Z-dev.N`）を持つ。反映の準備の段が、反映のたびに 1 つ取る（[採番](../release-channels.md#採番)）。人も Pull Request もバージョンを決めないので、並んだ Pull Request は番号を取り合わない。

| 使う所 | 番号を取れた反映 | 番号を取れない反映と、パイプラインの無い設置 |
| --- | --- | --- |
| フロント（`config.json` の `service_version`）・API の応答のヘッダ | `13.0.1-dev.4` | 年月日の番号の見せる形 |
| nd ランタイムの中の値（`nd-runtime --version`・要求のヘッダ・マニフェスト） | 中身が変わった反映の dev の番号。変わらなければ、前の版のまま配る | 年月日の番号の比べる値 |
| [拡張機能のバージョン](browser-extension.md#バージョンと配布物) の初めの 3 つの数 | 年月日の番号の比べる値 | 同じ |
| リリースのタグと GitHub Release | 年月日の番号の見せる形 | 同じ |

### dev の番号

- **取るのは束ねる前**。`infra/lib/release-claim.ts` が [通し番号](../release-channels.md#通し番号) と dev の番号を 1 回の書き込みで取り、環境変数 `ND_RELEASE_NUMBER` で束ねと合成に渡す
- **次の番号は、最後に取った dev の番号の次**。まだ無ければ、固定の点（`ndf-pin.json`）の NDF の番号を X.Y.Z とした `X.Y.Z-dev.1` にする。その X.Y.Z を stable が先に使っていたら、stable の PATCH を 1 つ上げた `-dev.1` にする
- **番号を取れなくても反映は止めない**。年月日の番号のまま続け、Release Manifest は作らず、指し先を変えない。パイプラインのスタックを反映する前の準備の手順も、dev の番号を受け取れないので、同じく年月日の番号のまま続く
- **中身の変わらない nd ランタイムは、前の版を引き継ぐ**。毎回その反映の番号で束ねるが、番号の文字列を除いた要約値が前の Release Manifest と同じなら、前の版と SHA-256 のまま配る。PC に要らない更新を出さないためである

### 年月日の番号

コミットの時刻から決まる番号である。

| 形 | 例（2027 年 1 月 5 日 9 時 3 分） |
| --- | --- |
| 見せる形 | `2027.01.05-0903` |
| 比べる値 | `2027.105.903` |

- 時刻は日本時間である。夏時間が無いので、時刻の順とバージョンの順がいつも同じになる
- 比べる値に `01` 月や `0903` のような先頭の 0 を付けない。semver の決まりに反し、今の比べ方で読めなくなる。0.x のすべてより新しい
- **組み立てた時刻でなく、コミットの時刻から決める**。最初の親だけを辿ったコミットを古い順に見て、前のものと同じ分か時刻が戻っていれば、前の次の分にする。同じコミットからはいつも同じバージョンになり、後のマージは必ず新しくなる
- **nd ランタイムの年月日の番号は、束ねた中身が最後に変わったコミットのもの**。候補のコミットの前の木から束ね直し、今の中身と同じなら、さらに前を見る。フロントだけの変更や、nd ランタイムが使わない契約の変更では、PC に更新が出ない。束ね方（`scripts/bundle.ts`）と、束ねる依存のバージョンが変わったときも、中身が変わったとみなす
- **リリースのタグは、stable のチャンネルができるまで年月日の番号の見せる形にする**。`.ndf/project.json` の `branch_strategy.release.version_form` を `datetime` にし、NDF が、固定した `main` のコミットの時刻（日本時間）から付ける。リリースを入れるのは自分で設置する人で、パイプラインの無い設置のフロントにも同じ番号が出る。stable の番号（`X.Y.Z`）にするのは、[stable を反映できるようになるとき](../release-channels.md#作りの-issue-の分け方) である。同じ分に 2 本マージされたコミットでは、NDF の付けるバージョンと上の数え方が違うことがあるので、[リリースの前に比べる](../../operations/pipeline-approval.md#リリースの承認と作り方)
- 計算は `packages/contracts/scripts/git-version.ts`（コミットの時刻）と `apps/nd-runtime/scripts/bundle.ts`（中身の比べ）が行い、形は `packages/contracts/src/version.ts` の 1 か所が持つ
- 組み立てには Git の履歴の全部が要る。取れなければ、誤ったバージョンを作らずに準備の段が失敗する

サービスのバージョンとコミットの番号は、`13.0.1-dev.4+0123456789ab`（年月日の番号なら `2026.12.16-2230+0123456789ab`）の形で反映のときに決める。API は [応答のヘッダー](api.md#応答に載せるバージョン) に出し、フロントは `config.json` の `service_version` から読む。

- **フロントのビルドには番号を埋めない**。番号だけが変わる反映（[stable へ上げるとき](../release-channels.md#dev-から-stable-へ上げる) など）で、フロントの配布物の中身を変えないためである
- `service_version` の無い `config.json`（端末に残る前の値など）でも起動し、番号だけを出さない
- `config.json` の形の検査は、知らない項目を拒む。項目を足した反映の後も、開いたままの前のフロントは、Service Worker が保存した前の値で動き続け、新しい版に切り替わってから新しい項目を読む
- 新しい版へ切り替わる前にページを読み込み直すと、前のフロントが新しい番号を出すことがある。切り替わるまでの間だけである
- 番号は起動のときに 1 度だけ読む。番号だけの反映では新しい版への切り替えが起きないので、開いたままのページは、読み込み直すまで前の番号を出す

フロントに見せる番号は nd-factory のバージョンの 1 つにし、部品の番号は詳しい表示にだけ出す。どの番号を見ればよいかを、迷わせないためである。NDF のバージョンは会話ごとの値で、最後のハートビートが載せた値を `local_sessions.list` の `ndf_version` で返す。NDF を更新した後のハートビートで新しい値に替わり、載せなくなった会話には前の値を残さない。

| 置き場 | 出すもの | 理由 |
| --- | --- | --- |
| PC とタブレットの [下端の帯](web-navigation.md#ナビゲーション) の右端 | `nd-factory 13.0.1-dev.4` | どのページからも、何も押さずに見える |
| [会話の状態](local-conversation.md)の「詳しく」 | その会話の NDF のバージョン。モデルやコンテキストの量がまだ届いていない会話では、この行が無いので出ない（[PC](../mock/issue-3071-talk.webp)・[スマートフォン](../mock/issue-3071-talk-phone.webp)） | 会話ごとの違いを確かめられる |
| [設定のいちばん下](web-settings.md#設定) | `nd-factory 13.0.1-dev.4` | 帯の無いスマートフォンでも見られる |
| その下の「部品のバージョン」（押すと開く） | フロントと API のコミットの番号と、PC ごとの nd ランタイムのバージョン（[PC](../mock/issue-3071-parts.webp)・[スマートフォン](../mock/issue-3071-parts-phone.webp)） | 不具合を調べるときにだけ要る |

- 帯にはコミットの番号を出さない。幅を使うわりに、ふだんは要らない
- 帯の幅が足りなければ、バージョンを先に隠し、つながり・マシン・使用率を残す。`ui/styles/frame-widths.css` の `.nd-bar` が、バージョンの文字を欄の 2 行目へ送って隠す。ほかの値と同じく、つながらない間は出さない
- アカウントのメニューには足さない。メニューの行の数を増やさず、帯と設定で足りる

| 比べた案 | 選ばない理由 |
| --- | --- |
| `major.minor.patch` を人が決める | 並んだ Pull Request の番号が衝突する |
| 組み立てた時刻 | 同じコミットを組み立て直すと変わる |
| nd ランタイムもマージのたびに変える | 関係の無い直しでも PC が更新をくり返し、常駐のプロセスが起動し直す |
| 変わったファイルの置き場だけで見分ける | nd ランタイムと API が同じ契約のファイルを使うので、API だけの変更でも PC に更新が出る |

## マージで作り直すファイル

`.ndf/project.json` の `workflow.regenerate` に、生成するファイルと作り直すコマンドの組を置く。NDF は作業ブランチへ宛て先のブランチをマージして衝突したとき、衝突したファイルがすべてどれかの組に当たれば、AI を呼ばずにそのコマンドで作り直す。

| 生成するファイル | 作り直すコマンド |
| --- | --- |
| `package-lock.json` | `npm install --package-lock-only` |
| 契約の生成物（`packages/contracts/generated/**`・設定と [承認の証拠](ndf-contract.md#承認の証拠) の JSON Schema・`infra/settings.example.json`・[マシンの経路の形](contracts.md#モジュールの構成) を集めた `machine-endpoint.generated.ts`・[フラグの定義](saas-admin.md#フラグの定義) を集めた `feature-flags.generated.ts`）と、API の [手元の会話の入口](machines.md#モジュールの構成) を集めた `parts.generated.ts` と、[コンテナの中の手順](session-scripts.md#コンテナの中の手順の組み立て) の `session.sh` と、フロントの色の CSS・経路と操作の対応表・翻訳のファイルを合わせたもの | `npm run generate` |

- **生成物の衝突は、作り直せば必ず解ける**。並んで進む Pull Request が同じ契約や依存を変えると、生成物だけがぶつかる。AI に手で合わせさせると、時間がかかるうえ、元と食い違う中身を作りうる
- **`npm run generate` の組は、このコマンドが書くファイルと同じにする**。挙げ漏らしたファイルが衝突すると AI に回り、挙げすぎると生成物でないファイルの衝突を作り直しで上書きしてしまう。生成物を足したら、ここにも足す。古い生成物は CI の `check` が落とす（[契約の生成物](contracts.md#流れ)）
- **手で書いた文を含むファイルは載せない**。`docs/operations/setup.md` のように一部だけを生成するファイルは、作り直しても手で書いた文の衝突が解けない
- **用語集の文書と、断片から組み立てる文書は載せない**。Git に置かないので、マージで衝突しない（[まとめの文書と断片](#まとめの文書と断片)）

## オーガナイザーの目録に足す手段

オーガナイザーが使うコマンドと使う時機は、NDF が持つオーガナイザーの目録に従い、セッションの始めに hook が会話へ入れる。nd-factory の開発にだけある手段は、`.ndf/settings.json` の `organizer.commands` で目録へ足す。

| 手段 | 使う時機 | 添える出来事 |
| --- | --- | --- |
| `nd-approvals` | 承認待ち・問い合わせがフロントに何行出るか、二重に出ていないかを読む | 承認ゲート |
| `nd-feature-usage <ファイル>` | `ndf supervisor` を回している間、1 日 1 回、[使われ方の少ない機能](../feature-usage.md#セッションの中で読む) を NDF の見張りが読むファイルに書く | — |
| `npm run deploy-notice` | `ndf supervisor` の結果を受けるたびに、検証環境への [反映の失敗の知らせ](pipeline.md#反映の失敗の知らせ) を受け取る | — |
| `nd-doc publish` | 人に見せる報告・比較・図を共有文書に出す | — |
| `nd-doc get` の後に `nd-doc publish --url` | 出した共有文書を直す | — |
| `session.sh update-ndf` | NDF の新しいバージョンで計画が止まったら、コンテナの NDF を上げる | 新しいバージョン |

- **手順の文書に書かず、目録へ足す**。文書に書いた手段は、会話の中で使う時機に思い出されない。目録に足すと、hook が出来事のときにその手段を 1 行で添える
- **どの行も、フロントから始めた会話にだけ出す**（`window` を `screen`）。これらのコマンドはセッションのコンテナか、そこへ渡す AWS の連携が無いと動かず、手元の CLI の会話に出すと打てない手段を勧めることになる
- 行の形は NDF の設定の形が決め、NDF が読めない行は目録にも出来事の知らせにも出ない。`tools/test/ndf-organizer-commands.test.ts` が、行の形と出来事への添え方、`update-ndf` がコンテナの手順にあること、`nd-feature-usage` の書く先が NDF の見張りの読む場所と同じで Git に入らないことを確かめる

## 使わない語の検査

`tools/test/nd-factory-docs.test.ts` が、使わない語を書いたファイルと行を出して落とす。CI の `check` で動く。

| 語の置き場 | 見るファイル |
| --- | --- |
| 用語集の各語の `deprecated`（替える語がある語） | `.ndf/glossary.json` の `check.paths`。一式の文書・新しいフロントの[モック](../mock/README.md)（チャットモード・ミッションモード・共有文書）・フロントのコード |
| `.ndf/glossary.json` の `check.banned.words` | 同じ設定の `check.banned.paths` |

どちらも、`check.banned.exclude` のファイルは見ない。挙げるのは、用語集から作る表（使わない語の列を持つ）と、もう直さない前のモックと、断片の側で見るまとめの文書だけである。新しく作るファイルは挙げない。新しいフロントのモックを足したら、`check.paths` と `check.banned.paths` の両方に足す。モックは場所を 1 つずつ書いているので、足し忘れると検査されない。

## 決めたことと理由

- **`AGENTS.md` を短く保ち、指針を分ける**。毎回読むものが長いと、守ってほしい約束が埋もれる
- **判断の基準は Skill でなく `.ndf/policy.md` に置く**。Skill はオーガナイザーにしか届かず、NDF は `.ndf/policy.md` の本文をワーカーとレフェリーの指示にも入れる（devbasex/ai-plugins#6489）。同じ基準を Skill に写さない。NDF は 8000 文字を超えた分を切って渡すので、指針はその内に収める
- **最終目標をオーガナイザーの Skill の「進め方」の先頭に置く**。[最終目標](../self-diagnosis.md#最終目標) は、開発中の問題を、オーナーの開発コンテナの会話に頼らず nd-factory の中だけで調べて直せることである。問題に当たったオーガナイザーが、外の会話へ頼む前に自分のセッションで調べ、足りない手段を起票するよう、手順として渡す。Skill には手順だけを書き、手段の一覧は写さない
- **MVV を持ち主の承認なしに変えない**。設計の根拠が MVV を指すので、黙って変わると、決めた理由が成り立たなくなる。版の一覧を JSON で持つ
- **NDF への設定をリポジトリに置く**。どの人と AI が回しても、同じテストと同じレビューの観点になる。個人の機械の値だけは、コミットしないファイル（`.ndf/worktree.local.json` と `.ndf/settings.local.json`）に分ける
- **コミットしないファイルの名前は、`.ndf/.gitignore` に書いてコミットしておく**。NDF は `.ndf/settings.local.json` を書くとき、`.ndf/.gitignore` にその行が無ければ足す。行をコミットしていないと、clone に未コミットの変更が残り、`main` で同じファイルが変わったときに早送りが止まる。その clone には、マージした設定が届かなくなる
- **リリースの前に待つ検査と、起動する CI を `.ndf/project.json` の `branch_strategy.release.ci` に書く**。`leak-check-push` が成功していないコミットをリリースしない決まりを、人の目に頼らず NDF に守らせるためである。書かないと、NDF は必須の検査だけを見て、`leak-check-push` が実行中でも承認を求める
  - `leak-check-push` は必須の検査にしない。`main` への push の後と、`main` の全体の `ci` でだけ動き、Pull Request では探さないので、必須にしてもマージの前には何も確かめられない
  - `leak-check-push` は `checks`（待つ検査）にだけ書き、`workflow`（起動する CI）には全体の `ci` を書く。全体の `ci` は `main` への push では動かず、結果の無いコミットが続くとリリースが止まる。起動した全体の `ci` の中でも `leak-check-push` が動くので、push ごとの実行が取り消されたコミットにも結果が出る（[理由](ci-schedule.md#決めたことと理由)）
  - NDF が起動するときと止まるときの扱いは [リリースの承認と作り方](../../operations/pipeline-approval.md#リリースの承認と作り方) にある。この設定が消えるか変わると、`tools/test/release-settings.test.ts` が落ちる
- **NDF への設定には、導入している NDF が読む項目だけを置く**。使う言語・ワークフローの一覧・データベースのように、読む仕組みの無い項目は写さない。NDF の設定の形は知らない項目を許さないうえ、リポジトリを見れば分かることを写すと、実物とずれても誰も気づかない
- **型検査は、同じマシンで同時に 1 本までにする**。型検査の `tsc` は 1 本で 2.0〜2.9 GB を使う。複数の `ndf run` の型検査が 3 本重なったとき、メモリ 24 GB のマシンで使えるメモリが 1.7 GB まで減り、スワップも使い切った。NDF は、`lint_slots` が無いと静的解析を待たせない。書いておくと、後の型検査は、前の 1 本が終わり、使えるメモリが NDF の下限以上に戻るまで待つ
  - 待つのは、`ndf run` の工程と AI が打つ型検査と、`ndf test-slot run` で打つ型検査である。人が `npm run typecheck` を直接打つと待たない
  - `eslint` などほかの静的解析は対象にしない。軽い検査まで順番に並べると、メモリは減らないのに待ち時間だけが延びる
  - 対象は `.ndf/project.json` の suite の名前で指す。名前がずれると、NDF は誤りを出さずに型検査を待たせなくなるので、`tools/test/ndf-lint-slots.test.ts` が落として知らせる
- **文書の画像は、枚数を縛らず、形式と重複を CI で止める**。フロントを変える Pull Request のたびに画像が増えるので、決まりが無いと、追跡するファイルの大半を画像が占める。枚数の上限は、要る説明まで削らせるので採らない。Git LFS は、clone と文書サイトとヘルプの組み立てのすべてに取得の手間と転送量の上限が付くので採らない
- **前からある PNG は、まとめて WebP に替えない**。替えた分も履歴に足され、clone はかえって大きくなる。`manual/images/` だけは、枚数が多く、フロントのヘルプでも配るので、先に替えた。ここに残る PNG も、撮り直すときに替える
- **今の姿と理由を 1 つの一式に集める**。要求・全体の設計・機能ごとの作りが散ると、どれが今の姿か分からなくなる。下書きや設計の経緯を残しても同じことが起きるので、確定した後は消す。`AGENTS.md`・指針・コードの注釈も、この一式の設計書と詳細設計書を指す。用語の照合も、この 2 つを読む。ファイルとの対応は [CI と手元の検査](ci.md) が確かめる
- **よく変わるファイルを受け持つ詳細設計書は、受け持ちごとに小さく分ける**。NDF の文書の工程は、変えたファイルを `covers:` で受け持つ詳細設計書を読んで書き直す。大きい文書がよく変わるファイルを受け持つと、関係の無い章まで Pull Request のたびに AI に読ませる
- **作る順番は実装計画だけに置き、変えるときは先に実装計画を直す**。順番の表が 2 つあると、どちらで流すかが人と AI で食い違う。どの Issue がどのマイルストーンに属するかは GitHub が持ち、実装計画には、いま届けるマイルストーンの Issue の順と依存だけを書く
- **NDF と nd-factory が使うツールとイメージは、常に最新を使う**。特に AI のエージェントが開発しているツール（Claude Code・Codex・Kiro）は、固定すると書き換えるまで古くなり続ける。npm のライブラリ（`package-lock.json`）は対象にしない。最新の保ち方は使う場所で 2 つに分ける
  - セッションのコンテナ: 版・SHA-256・ダイジェストをコードに書かず、配布元の署名か要約値で照合して、入れるたびに最新を入れる。系列（メジャー版）も既定では指定せず、残すときは理由を設計書に書く（[セッションのイメージ](session-images.md#版を固定しない)）
  - CI と開発の道具・イメージ・GitHub Actions・Node.js・照らす NDF: 版を固定し、Renovate が新しい版の Pull Request で上げる。人は値を書き換えない。使うたびに最新を解くと、新しい版で検査が落ちたときに関係の無い Pull Request がすべて止まるためである（[CI の道具とイメージの版](ci.md#道具とイメージの版)）
- **索引の専用の組み立てを作らない**。NDF の `ndf records docs split`・`build` は表の 1 行も 1 つの断片にするので、索引の行を足す Pull Request どうしが衝突しない。2026-12-19 から 21 までの取り込みのマージ 129 回のうち 107 回が衝突し、67 回は文書と用語集だけの衝突だった（[#1825](https://github.com/devbasex/nd-factory/issues/1825)）
  - 断片に分けた後の測り直し（[#1874](https://github.com/devbasex/nd-factory/issues/1874)、2026-12-23 10:20 UTC に測った）: 分けた Pull Request（#1845、2026-12-21 21:50 UTC）の後の取り込みのマージは 37 回で、35 回が衝突した。同じ方法（取り込みのマージの 2 つの親を `git merge-tree --write-tree --name-only` に渡す）で、`develop` と `main` のどちらへ向けた作業ブランチも数えた。版上げと `main` を `develop` へ戻す Pull Request は除いた

    | 対象 | 取り込みのマージ | 衝突 | 文書と用語集だけの衝突 | コードを含む衝突 |
    | --- | --- | --- | --- | --- |
    | 前の値（2026-12-19 から 21 まで） | 129 | 107（83%） | 67 | 40 |
    | 前の期間を今回の手順で数え直した値 | 128 | 120（94%） | 75 | 45 |
    | #1845 の後のすべて | 37 | 35（95%） | 9 | 26 |
    | うち #1845 の前に起こしたブランチ | 28 | 26 | 7 | 19 |
    | うち #1845 の後に起こしたブランチ | 9 | 9 | 2 | 7 |

    - 37 回で多いファイルは `design.md` 17 回・`README.md` 11 回・`mock/README.md` 8 回・`apps/nd-runtime/src/run.ts` 8 回・`infra/test/app-stack.test.ts` 8 回・`detail/machine-security.md` 7 回・`packages/contracts/test/operations.test.ts` 7 回。後に起こしたブランチの 9 回では `packages/contracts/src/rows/local.ts` の 3 回が最も多く、`design.md`・`README.md`・`mock/README.md` の衝突は `main` への切り替えの Pull Request（#1959）の 1 回だけだった
    - 衝突の割合は下がっていない。前の期間を数え直すと衝突が 13 回多く、前の値との差（83% と 95%）には数え方の違いが混ざる。違いの原因は分かっていない。取り込みのマージは衝突を解くときに作ることが多く、割合は高く出やすい。#1845 の後に作ってマージした Pull Request 54 件のうち 43 件は、取り込みのマージが 1 回も無い
    - 同じ期間に次の変更も入ったので、差を断片に分けた効果だけとは読めない（日時は UTC）。devbasex/ai-plugins#6980（実際に衝突する組だけをマージの列に並べる）は 2026-12-22 13:37、#1916（設計の Pull Request は断片だけを足す）は 13:47、#1915（共有のコードのファイルを分ける）は 14:33 から 19:13 までで、翻訳のファイルの残りは 21:24。`main` への切り替え（#1914）は、切り替えの Pull Request のマージが 2026-12-23 02:27、`develop` を消したのが 03:10。すべてが入った後の取り込みのマージは 1 回だけである
- **使わない語の一覧を持つ**。同じものを違う語で呼ぶと、AI は別のものとして作る
- **フロントの確かめは人の確認の条件（`human:`）にせず、同じ Pull Request の e2e で確かめる**。見え方・幅ごとの配置・操作の流れは e2e が assert できる。人へ回すと、確認の Issue と [受け入れテスト](../human-checks.md) が持ち主の手元に溜まり続ける。人に残す条件の線引きは [プロジェクトの指針](../../../.ndf/policy.md) に、e2e の置き方は [CI と手元の検査](ci.md) にある
