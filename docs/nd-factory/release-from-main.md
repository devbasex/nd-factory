# `main` の 1 本で開発し、GitHub Release のタグから本番へ出す

`develop` を閉じて `main` だけにし、本番へは GitHub Release のタグから反映する形にした設計の記録である。nd-factory 自体の開発（A）の決まりと道具を変える。利用者のプロジェクトの開発（B）は変えない。Issue は [#1914](https://github.com/devbasex/nd-factory/issues/1914) で、設計は 2026-12-22 にオーナーが承認し、**切り替えは 2026-12-23 に済んだ。** `develop` は無く、開発は `main` の 1 本で行い、リリースは GitHub Release で出している。切り替えの後に要らなくなった非公開の漏れの検査も消した（[#1979](https://github.com/devbasex/nd-factory/issues/1979)）。今の仕組みの正本は、[反映のパイプライン](detail/pipeline.md)・[CI](detail/ci.md)・[リポジトリの決まり](detail/repository.md)・[漏れの検査](detail/leak-check.md) である。この文書の「今の」「変える」は、切り替えの前から見た書き方のまま残してある。

本番の環境とパイプラインは、この Issue では作らない。形だけをここで決める。

## 承認で決めること

| # | 問い | 推す案 | 詳しい所 |
| --- | --- | --- | --- |
| 1 | `main` へのマージを本番のリリースとする決定（142・158）を改めるか | 改める。`main` へのマージは検証環境への反映で、承認は要らない。承認は、出すコミットを決めて GitHub Release を作る前に 1 回だけ取る | [改める決定](#改める決定) |
| 2 | `main` へのマージに、最新の `main` の取り込みを求めるか | 求めない（今の `develop` と同じ）。求めると、1 本入るたびに残りの PR がすべて取り込みと CI をやり直す | [ルールセット](#ルールセット) |
| 3 | `develop` を残すか消すか | 消し、同じ名前で作り直せないようにする。中身はすべて `main` にある | [切り替えの手順](#切り替えの手順) |
| 4 | `main` 宛ての PR ごとの、非公開の漏れの検査をどうするか | やめる。実際の値は、今の `develop` と同じく push の後の `leak-check-push` で探し、成功していないコミットはリリースしない | [漏れの検査](#漏れの検査) |
| 5 | まとめの文書を Git に置き続けるか | 置かない。文書サイトの公開のときに組み立てる。GitHub の上で読む人は文書サイトへ移る | [まとめの文書](#まとめの文書) |
| 6 | タグで始まった実行が、タグの指すコミットを使うことの確かめ方 | 反映の段を持たない試しのパイプラインを、検証環境のアカウントに一時的に作り、確かめたら消す。**この設計の承認は、[下の手順](#タグの指すコミットの確かめ)で作って消すこと（MVV の P1）の承認を兼ねる** | [タグの指すコミットの確かめ](#タグの指すコミットの確かめ) |
| 7 | `AGENTS.md` と指針の、反映の指示の書き換え（[A5](detail/pipeline.md#承認を受ける操作)） | [下の文](#agentsmd-と指針の文)に差し替える | [AGENTS.md と指針の文](#agentsmd-と指針の文) |

次の 3 つは、この設計の承認に含めない。実物の差分が出てから、それぞれ承認を取る。

- `develop` を最後に `main` へ入れるマージ（リリース承認ゲート）
- 切り替えの PR を `main` へ入れるマージ（リリース承認ゲート。この時点ではまだ今の決まりが効いている）
- パイプラインのスタックの起点を `main` に変える反映（差分と確認の値）

## なぜ変えるか

直近のマージ済み PR 200 件（2026-12-22 の測定）では、作ってからマージまでの中央値が 68 分、90% 点が 5.8 時間だった。`ndf run` の時間は、実装の 76 時間に対してマージの工程が 253 時間だった。200 件のうち 38 件は、`main` への版上げの PR と、`develop` へ戻す PR である。戻す PR を 7 件見ると、`develop` の中身はどれも変わっていなかった。

ブランチを 2 本にしているのは、検証と本番の反映先を分けるためである。しかし本番の環境はまだ無く、2 本目が運ぶ相手はいない。反映先を分けるのに要るのは、2 本目のブランチではなく、**どのコミットを本番へ出すかの印**である。タグが印になれば、ブランチは 1 本で足りる。

| 比べた案 | 選ばない理由 |
| --- | --- |
| 今の 2 本のまま、戻す PR だけをやめる | `main` のマージコミットが `develop` に無くなり、次の昇格の PR が最新の取り込みを満たせない |
| `main` へのマージで本番へも反映する | マージのたびに本番の承認が要る。承認を外せば、検証環境で確かめる前に利用者へ届く |
| リリースごとにブランチ（`release/*`）を切る | 直しを 2 か所へ入れることになり、戻す PR がまた要る。本番で複数の版を並べて保守する予定も無い |
| GitHub のマージキューを使う | 列に入るたびに全体の `ci`（約 26 ジョブ）がもう 1 回流れる。組織で同時に動けるジョブは 20 までで、push のたびの `ci` を定期にまとめた理由（[CI の決めたこと](detail/ci-schedule.md#決めたことと理由)）と逆になる。`main` が PR の組み合わせで壊れることが増えたら、もう一度比べる |

## 目指す形

```mermaid
flowchart LR
  P["PR"] -->|必須の CI。承認は不要| M["main"]
  M -->|push で起動| S["検証環境へ反映"]
  S --> C["出すコミットを選ぶ"]
  C --> A{"オーナーの承認"}
  A -->|承認| R["GitHub Release とタグ"]
  R -->|タグの push で起動| D["本番へ反映"]
  R --> I["自分で設置する人"]
```

| 段階 | 起きること | 承認 |
| --- | --- | --- |
| PR を `main` へマージする | CodePipeline が検証環境へ反映する | 不要 |
| 出すコミットを選ぶ | 検証環境で確かめた `main` のコミットを 1 つ決める | オーナー。リリース承認ゲート |
| GitHub Release を作る | そのコミットにタグが付き、本番のパイプラインが同じコミットを反映する | 済み |

- 反映は CodePipeline のまま行い、GitHub Actions に AWS の資格情報を置かない
- 設計の承認など、中身の承認は変わらない
- 本番の環境ができるまで、Release が届く先は自分で設置する人だけである

### 改める決定

| 決定 | 今 | 改めた後 | 理由 |
| --- | --- | --- | --- |
| 158 検証と本番の分け方 | ブランチで分ける。`develop` が検証環境、`main` が本番 | ブランチは `main` だけにし、`main` への push が検証環境、リリースのタグの push が本番の起点になる | 158 が避けたかったのは「検証のたびに承認する」か「承認なしで本番へ入れる」かの二択である。タグで分けても、承認は 1 回で済む。2 本目のブランチの代償（PR の 19% が 2 本を合わせるためだけのもの）だけが無くなる |
| 142 `main` へのマージの承認 | `main` へのマージを本番のリリースとし、承認を受ける。`.ndf/project.json` に `main` を自動で反映する行を残す | 承認を受けるのは、GitHub Release とタグを作る操作である。`main` を本番へ自動で反映する行は消し、本番の環境に `approval: true` を書く | 人が止められる最後の時点は、マージの前からタグの前へ移る。行を残すと、すべての PR が承認を求めて止まる |

変わらないこともある。商用利用の開始は持ち主が宣言し（決定 156）、反映の個々の実行は承認を待たず、起点と権限の変更は [A1〜A6](detail/pipeline.md#承認を受ける操作) の承認を受ける。

## リリースの手順

NDF の `ndf run --release` は、バージョンのファイルを持たず日付と時刻のバージョンを使う `trunk` のリポジトリで、版上げの PR を作らない。渡されたコミットを固定し（`--commit <コミット>`。省けば、必須の検査と `leak-check-push` がすべて通った最も新しいコミット）、これらの検査の成功を確かめ、承認を求め、承認の後にそのコミットへタグと GitHub Release を作る（devbasex/ai-plugins#6982）。承認を待つ間に `main` が進んでも、固定したコミットは変わらない。

| 順 | だれが | すること |
| --- | --- | --- |
| 1 | オーガナイザー | 出すコミットを決める。検証環境への反映が成功し、マージの後の確かめで不具合が残っていないものにする |
| 2 | オーガナイザー | `npm run -s service-version -- <コミット>` の `+` より前が、NDF の出すバージョンと同じことを見る。同じ分に 2 本マージされたコミットでは違うことがあるので、そのときは次のコミットにする |
| 3 | NDF | 必須の検査と `leak-check-push` の終わりを待ち、すべて成功したら、前の Release からの変更の一覧・コミット・検証の結果を材料に、承認を求める |
| 4 | オーナー | 承認するか、理由を添えて却下する |
| 5 | NDF | タグ（`2026.12.23-1010` の形。`v` を付けない）と GitHub Release を作る |
| 6 | CodePipeline | 本番の環境ができた後は、タグの push で反映する |

**順 1 で決めたコミットは `--commit` で渡す。** 省くと NDF が検査の結果だけで選ぶので、検証環境への反映とマージの後の確かめが済んでいないコミットを出し得る。全体の `ci` は push では流れないので、結果の無いコミットを渡すと「必須のチェックが通っていない」と止まる。検査の成功したコミットが 1 つも無いときに `--commit` を省くと、NDF が `main` の先頭で全体の `ci` を起動して待つ。使い分けは [リリースの承認と作り方](../operations/pipeline-approval.md#リリースの承認と作り方) にある。

急ぎの直しも `main` に入れ、同じ手順で出す。その時点の `main` の変更も一緒に出るので、まだ見せたくない機能は [フィーチャートグル](feature-toggles.md) の下に置く。

### 悪いリリースを戻す

前のタグを反映し直す操作は用意しない。戻す変更を `main` に入れ、新しい Release を作る。タグは動かせず、手で始めた実行は反映の直前の検査が止めるので、道は 1 つである。前のコードがそのまま動くことは、[DB の変更の分け方](#開発の決まりに足すこと)が守る。

## 変えるもの

### NDF の設定

`.ndf/project.json` の `branch_strategy` を次のように変える。書いていないキーはそのままにする。

| キー | 今 | 変えた後 |
| --- | --- | --- |
| `release_strategy` | `merge_base_branch` | `trunk` |
| `branches.base` | `develop` | `main` |
| `sprint` | `start: base`・`doc_prs: base` | `start: production`・`doc_prs: sprint`（`trunk` で決まっている値） |
| `release.tag` | `null` | `{version}` |
| `release.github_release` | `false` | `true` |
| `release.deliveries` の本番の行 | `kind: auto`（`main` へのマージ） | `kind: manual`・`channel: production`。起動はリリースのタグで、`manual_reason` に「`main` へのマージでは届かず、承認の後のタグで届く」と書く |
| `release.deliveries` の検証環境の行 | 起点は `develop` | 起点は `main`。`channel: base` は変えない |
| `deploy_environments` | 無い | `staging`（`role: verify`・`channel: base`・`approval: false`）と `production`（`role: production`・`channel: production`・**`approval: true`**） |

**`approval: true` を落とすと、リリースが承認なしで通る。** `trunk` ではベースと本番のブランチが同じなので、NDF は環境の `approval` が無ければフェーズで決め、今のフェーズ `initial` では承認を求めない。NDF 12.6.8 の判定のコードに上の設定を渡して、次を確かめた。

| 渡した設定 | リリースの承認 | `main` へのマージの承認 |
| --- | --- | --- |
| 上の表のとおり | 求める | 求めない |
| `production` の `approval` を書かない | **求めない** | 求めない |
| 本番の行を `kind: auto` のままにする | 求める | `ndf ci merge` が求める |

この 3 行のうち 1 行目を保つテストを、設定と同じ PR で `tools/test/` に足す。`trunk`・`approval: true`・本番の行が `auto` でないことの 3 つを見る。

`.ndf/release.json` は、まとめの文書を組み立てる手順だけを持つので消す。`.ndf/settings.json` の環境の説明の `develop` は `main` に直す。

### ルールセット

| 対象 | 決まり | 迂回できる主体 |
| --- | --- | --- |
| `main` | 今の `main-protection` のまま（PR と必須の CI が必須、作成・削除・強制 push の禁止）、最新の取り込みを必須にする設定（`strict_required_status_checks_policy`）を外し、必須の検査に抜けていた `e2e-screens` を足す | 無し |
| `develop` | ブランチを消した後も `develop-protection` を残し、作成の禁止で作り直しを止める | 無し |
| タグの作成（`release-tag-creation`） | すべてのタグ（`~ALL`）の作成を制限する | リポジトリの管理者のロール |
| タグの固定（`release-tag-immutable`） | すべてのタグ（`~ALL`）の更新・強制 push・削除を禁じる | 無し |

- **最新の取り込みを求めない**。引き換えに、別々に通った PR の組み合わせで `main` が壊れることがある。今の `develop` と同じく、1 日 3 回の全体の実行で見つける。壊れたコミットは必須の検査が通らないので、リリースには進まない
- **タグのルールセットを 2 つに分ける**。迂回はルールセットの単位でしか決められない。1 つにすると、作れる人が動かすことも消すこともできる
- **対象を `20*` でなくすべてのタグにする**。このリポジトリにほかのタグは無い（2026-12-22 に 0 件）。ブランチと同じ名前のタグで参照を差し替える手口も止まる
- **オーナーと AI は区別できない**。2 人が同じ GitHub のアカウントを使うので、作成の制限が止めるのは、管理者でない人と自動化だけである。AI が承認なしに出さないことは、NDF の承認ゲートで守る。[商用利用の前に決めること](#商用利用の前に決めること) に続きを書く

### CI

| ファイル | 変えること |
| --- | --- |
| `.github/workflows/ci.yml` | `main` を `develop` へ戻す PR を見分ける条件を `e2e-scope` から消す。定期の回はデフォルトブランチで動くので、起動の条件は変えない |
| `.github/workflows/leak-check-push.yml`・`ndf-contract.yml` | `branches` を `[main]` にする |
| `.github/workflows/docs-pages.yml` | `branches` を `[main]` にする |
| `tools/checks/src/assembled-docs.ts` | [まとめの文書](#まとめの文書) のとおりに変える |
| `tools/test/ci-definition.test.ts` ほか | 上に合わせる。戻す PR のテストは消す |
| GitHub の環境 `github-pages`・`leak-scan` | 使えるブランチを `main` だけにする |

定期の回が落ちたときの Issue の題は、デフォルトブランチの名前から決まるので `デフォルトブランチ main の…` に変わる。`develop` の題で開いている Issue は、切り替えのときに閉じる。Renovate はデフォルトブランチへ PR を出すので、設定を変えない。

### 漏れの検査

すべての PR が `main` へ向くと、非公開の検査（ステータス `leak-check-secret`）が、すべての PR に掛かる。この検査は 15 分ごとの起動を待ち、最新の `main` の取り込みも求めるので、[なぜ変えるか](#なぜ変えるか) の詰まりをそのまま作り直す。2026-12-22 の `main` のルールセットには、このステータスはまだ入っていない。

そこで、この条件をやめる。値は push した時点で公開されるので、マージの前に止めても漏れは防げず、早く気づけるだけである。commit の前の手元の検査と、秘密を使わない `leak-check`（必須）は残る。

- 実際の値は、`main` への push ごとの `leak-check-push` が探す。**切り替えの前に、環境 `leak-scan` の使えるブランチ・秘密・変数を [手順書](../operations/ci-checks.md#秘密と変数の登録) と 1 つずつ照合し、そろえる。** 2026-12-22 には、使えるブランチの制限が付いていなかった
- `leak-check-push` は必須の検査ではないが、`.ndf/project.json` の `release.ci.checks` に書いてあるので、NDF が成功するまで承認を求めない（[リリースの手順](#リリースの手順) の順 3）
- 非公開のリポジトリの起動のワークフローは、切り替えと同時に止めた。このリポジトリに置いていた見本・ワークフロー `leak-check-secret.yml`・検査のコードは、切り替えの後の [#1979](https://github.com/devbasex/nd-factory/issues/1979) で消した（[やめた理由](detail/leak-check.md#決めたことと理由)）

### まとめの文書

`.ndf/project.json` の `workflow.assembled_docs` を `release` から `untracked` にする。NDF が既に持つ形で、まとめの文書を Git で追わない。

- まとめの文書（[一覧](detail/repository.md#まとめの文書と断片)）と用語集の文書を Git から外し、`.gitignore` に足す。断片と用語集のもとのデータだけが残る
- 組み立ては、`docs-pages.yml` が公開の前にする。この手順は今もあり、変えない
- 手元で読むときは `ndf records docs build` と `ndf records glossary render` を打つ。Git が追わないので、戻す手間は無い
- `tools/checks/src/assembled-docs.ts` は、「まとめの文書を足した PR を落とす」に変える。`glossary.json` へ新しい語を足した PR を落とす検査は残す
- `AGENTS.md` など、残る文書からまとめの文書へのリンクは、GitHub の上では開けなくなる。入口の `AGENTS.md` は文書サイトの URL を指す。文書どうしの相対リンクは、サイトでも手元でも開けるので変えない

版上げの PR が無くなるので、組み立てた文書をコミットする機会も無くなる。CI がマージの後にコミットする案は、ルールセットを迂回する書き込みの権限が要るので採らない。

### 反映のパイプライン（検証環境）

設定のファイルの `pipeline.branch` を `main` にし、設置のコマンドでパイプラインのスタックを反映する。コードは変えない。`main` のルールセットは、nd ランタイムの配布物に署名する条件（PR と必須の CI・強制 push と削除の禁止）を既に満たす。

バージョンは最初の親だけを辿って決めるので、起点が替わると、辿るコミットの列も `develop` から `main` に替わる。nd ランタイムは中身が同じでも新しいバージョンになり、PC の更新が 1 回起きる。

### 商用の本番のパイプライン

この Issue では作らない。作るときは次の形にする。

| 項目 | 形 |
| --- | --- |
| 置き場所 | 検証環境と別の AWS のアカウント。資格情報を、AI の作業する環境に置かない |
| 起点 | 設定に `pipeline.release_tag`（例 `20*`）を足す。書いた設置では、ブランチでなくタグの push で起動する。`pipeline.branch` は、タグの指すコミットが入っているはずのブランチを表す |
| 反映の直前の検査に足すこと | ① 取ったコミットを指すリリースのタグがある、② そのコミットが `main` の履歴にある、③ タグの固定のルールセットが有効である。どれかを読めないか、外れれば止める。公開のリポジトリなので、GitHub の token は要らない |
| 今の検査から変えること | 「商用の本番なら拒む」は、`pipeline.release_tag` のある設置では外す。それ以外の設置では残す |

① があるので、CodePipeline がタグでなく `main` の先頭を取ったとしても、違うコミットは本番へ入らない。

#### 商用利用の前に決めること

本番のパイプラインに、手動の承認の段を足すか。オーナーが、商用利用の開始を宣言する前に決める。

推すのは足す案である。GitHub のアカウントが 1 つである限り、タグを作ったのがオーナーか AI かを GitHub では区別できない。AWS のアカウントを分け、承認できるロールをオーナーだけに渡せば、技術で区別できる。引き換えに、承認が 2 回になる。GitHub のアカウントを分けられれば、タグの作成をオーナーに限る方が 1 回で済む。

### 自分で設置する人

[設置の手順](../operations/setup.md) の前提に、最新の Release のタグを使うことを書く。`main` の先頭は検証環境で確かめる前なので、勧めない。

```bash
git clone https://github.com/devbasex/nd-factory.git && cd nd-factory
git checkout "$(curl -fsSL https://api.github.com/repos/devbasex/nd-factory/releases/latest | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).tag_name')"
```

更新では `git fetch --tags` の後に新しいタグへ切り替え、`diff` から打つ。**Release を飛ばさず、古い順に 1 つずつ入れる。** 飛ばすと、「使う」の Release での行の移行をしないまま「消す」の Release が入る。

### 開発の決まりに足すこと

[言語と書き方の決まり](detail/ci.md#言語と書き方の決まり) と同じ文書に、次の章「リリースをまたぐ変更」を足す。

| 決まり | 中身 | 理由 |
| --- | --- | --- |
| DB の変更は、足す・使う・消すを別々の Release に分ける | 1 つ目で新しい列・表・行の版を足し、読めるようにする。2 つ目で書き始め、前からある行を移す。3 つ目で、古い形の行が 0 件と数えてから古い形を消す。同じ Release に 2 つを入れない | 反映の間は新旧のコードが同じ表を読む。どの Release でも、1 つ前のコードが動く |
| 本番の API は、1 つ前の Release の nd ランタイムとも動く | 要求と応答の項目を足すのはいつでもよい。消す・必須にする・意味を変えるのは、前の Release の nd ランタイムがもう使っていないときだけにする。`ND_RUNTIME_MIN_VERSION` を、前の Release の nd ランタイムより新しい値にしない | PC の更新は反映より後になる。更新の途中や、電源の入っていない PC がある |

検証環境では、分けた変更を続けてマージしてよい。数えるのはマージでなく Release である。行の版の細かい手順は [行の版を上げる](detail/database.md#行の版を上げる) にあり、変えない。

### AGENTS.md と指針の文

`AGENTS.md` の「反映の経路」の、運用する環境の行を次にする。

> アプリのスタックは反映のパイプライン（`main` への push → 準備 → 反映。人の承認の段は持たない）だけで反映する。`main` へのマージはリリースの承認を取らない。本番のリリースは GitHub Release を作ることで、その前にリリース承認ゲートで持ち主の承認を受け、`ndf run --release` だけで作る。タグを手で作らない。本番の環境ができるまで、Release では何も反映されない。パイプラインのスタック自身は設置のコマンドで反映する（`--stack pipeline`）

`.ndf/policy.md` の「進め方」の 2 項目を次にする。

> - リリース（GitHub Release とタグを作ること）は、リリース承認ゲートで持ち主の承認を受けてから AI が行う。`main` へのマージは承認を取らない。持ち主に GitHub のページの操作（Approve や手でのマージ）を求めない
> - 反映のパイプラインの個々の実行（準備・反映）は人の承認を待たず、本番系へ届く操作に含めない。検証環境の起点は `main` で、本番の起点はリリースのタグである。MVV 判定ではリリースの承認に代えない。権限の変更・反映の段への遷移の停止と再開などの運用の操作（A1〜A6）には、それぞれの承認の条件を当てる

同じ PR で、次の文書の `develop` も直す。[反映のパイプライン](detail/pipeline.md)（決定 142・158 を含む）・[CI](detail/ci.md)・[リポジトリの決まり](detail/repository.md)・[漏れの検査](detail/leak-check.md)・[マシンの安全](detail/machine-security.md)・[要求定義書](requirements.md)・`docs/operations/` の手順書・オーガナイザーの Skill・用語集の「定期の全体の実行」「日付と時刻のバージョン」「まとめの文書」。手順書の「[基点の決め方](../operations/pipeline-approval.md#基点の決め方)」の基点は、最後に `develop` を入れたマージコミットに置き直す。

変えない `develop` もある。`apps/nd-runtime/session/session.sh` が push しないブランチの名前は、利用者のプロジェクトのためのもので、そのまま残す。

## 切り替えの手順

**2026-12-23 にすべての順を終えた。** 次の表は、そのときに行った手順の記録で、もう一度行うものではない。今は、`main` のルールセットが最新の取り込みを求めず、`develop` は無く、`develop-protection` の作成の禁止が作り直しを止めている。リリースの手順は [リリースの承認と作り方](../operations/pipeline-approval.md#リリースの承認と作り方) にある。

「承認」の無い行は、この設計の承認の後にオーガナイザーが進めた。

| 順 | すること | 承認 | 次へ進む条件 |
| --- | --- | --- | --- |
| 0-1 | [タグの指すコミットの確かめ](#タグの指すコミットの確かめ) を行う | この設計 | 結果を [#1914](https://github.com/devbasex/nd-factory/issues/1914) に書いた |
| 0-2 | 「[変えるもの](#変えるもの)」の PR（以下「切り替えの PR」）を用意する。マージはまだしない | 中身はこの設計 | 差分を見られる |
| 0-3 | 環境 `leak-scan` を手順書とそろえる。`github-pages` の使えるブランチに `main` を足す | この設計 | — |
| 1 | `ndf supervisor` で新しい着手を止め、開いている PR を減らす。人の承認を待つ PR は、開いたまま進む | — | CI とマージを待つ PR が無い |
| 2-1 | `develop` を最後に `main` へ入れる。今の手順（`ndf run --release`）で行う。マージの後に NDF が `main` を `develop` へ戻すのは、これが最後の 1 回になる | リリース承認ゲート | `git diff origin/main origin/develop` が空 |
| 2-2 | そのマージコミットにタグを付け、GitHub Release を作る。次の Release の変更の一覧の起点になる。無いと、NDF は最初のコミットから数える | 2-1 と同じ | Release が 1 件ある |
| 3-1 | 切り替えの PR の宛て先を `main` にして入れる。まだ今の決まりなので、`main` へのマージとして承認を受ける | リリース承認ゲート | マージした |
| 3-2 | `main` のルールセットから最新の取り込みを外し、タグのルールセットを 2 つ作る | この設計（A6） | API で読み直した中身が [表](#ルールセット) と同じ |
| 3-3 | デフォルトブランチを `main` にする。環境の使えるブランチから `develop` を外す。非公開の検査の起動を止める | この設計 | — |
| 3-4 | 開いている PR の宛て先を移す（`gh pr edit <番号> --base main`）。PR の無い止めた実行は、記録の宛て先も直す（[NDF に頼むこと](#ndf-に頼むこと)） | — | `develop` 宛ての開いた PR が 0 件 |
| 3-5 | メインディレクトリを `main` に切り替え、`git remote set-head origin -a` を打つ。流している PC のすべてで行う | — | — |
| 3-6 | 設定のファイルの `pipeline.branch` を `main` にし、パイプラインのスタックを反映する。スタックに埋め込まれた bootstrap の期待値が AWS にあるものと違えば、先に[アプリ専用の bootstrap を更新する](../operations/pipeline-approval.md#bootstrap-を作る版を上げる)。片方だけでは、次の反映が直前の検査で止まる | 差分と確認の値 | 次の `main` へのマージで検証環境への反映が成功した |
| 4 | `develop-protection` から削除の禁止を一時的に外して `develop` を消し、削除の禁止を戻す | この設計（A6） | `develop` への push が作成の禁止で断られ、`develop` 宛ての PR を作れない |
| 5 | `ndf supervisor` を再開する | — | 最初の PR が `main` に入った |

- 順 2-1 から 3-6 までの間のマージは、検証環境へ反映されない。3-6 の後の最初のマージで、まとめて反映される
- 宛て先を移すのは、`develop` を消す前にする。先に消すと、GitHub が PR を閉じる
- 2-1 で `main` は `develop` のすべてを含むので、宛て先を移しても PR の差分は変わらない

## 戻し方

どこまで進んだかで、戻すものが変わる。データは変えないので、データの戻しは無い。

| 止まった所 | 戻し方 |
| --- | --- |
| 0 | 試しのパイプラインを消し、切り替えの PR を閉じる |
| 1〜2 | `ndf supervisor` を再開する。最後のマージは、今までのリリースと同じ形なので戻さない。`main` を `develop` へ戻す PR を出せば、今までの運用が続く |
| 3 | 切り替えの PR を取り消す PR を `main` へ入れ、`main` を `develop` へ戻す。デフォルトブランチ・`main` のルールセット・PR の宛て先を元に戻す。パイプラインのスタックを反映していれば、`pipeline.branch` を `develop` にしてもう一度反映する（差分の承認が要る） |
| 4 の後 | `develop-protection` の作成の禁止を一時的に外し、`main` の先頭から `develop` を作り直し、3 の行のとおりに戻す |

タグと Release は残す。タグのルールセットも、残して害が無い。

## タグの指すコミットの確かめ

AWS の文書は、ブランチの条件で起動した実行が、設定の `BranchName` でなく push されたブランチを使うと書いている。タグの条件で起動した実行が、どのコミットを使うかは書いていない（[起動の条件](https://docs.aws.amazon.com/codepipeline/latest/userguide/pipelines-filter.html)、2026-12-22 に確認）。`BranchName` は必須なので、先頭のコミットを取る恐れが残る。

検証環境のアカウントに、取る段と、だれも承認しない手動の承認の段だけを持つパイプラインを作って見る。反映の段もビルドも無いので、検証環境には触れない。今のパイプラインを一時的に書き換える案は、その間のマージが反映されず、前のコミットで検証環境を上書きする恐れもあるので採らない。

1. 次のテンプレートを、一時的なスタック `nd-tag-probe` として作る。接続は、検証環境のパイプラインのものを使う

   ```yaml
   Parameters:
     ConnectionArn: { Type: String }
   Resources:
     Artifacts:
       Type: AWS::S3::Bucket
     Role:
       Type: AWS::IAM::Role
       Properties:
         AssumeRolePolicyDocument:
           Version: "2012-10-17"
           Statement:
             - { Effect: Allow, Principal: { Service: codepipeline.amazonaws.com }, Action: sts:AssumeRole }
         Policies:
           - PolicyName: probe
             PolicyDocument:
               Version: "2012-10-17"
               Statement:
                 - { Effect: Allow, Action: [codestar-connections:UseConnection, codeconnections:UseConnection], Resource: !Ref ConnectionArn }
                 - { Effect: Allow, Action: [s3:GetObject, s3:PutObject], Resource: !Sub "${Artifacts.Arn}/*" }
                 - { Effect: Allow, Action: [s3:GetBucketLocation, s3:GetBucketVersioning], Resource: !GetAtt Artifacts.Arn }
     Pipeline:
       Type: AWS::CodePipeline::Pipeline
       Properties:
         PipelineType: V2
         RoleArn: !GetAtt Role.Arn
         ArtifactStore: { Type: S3, Location: !Ref Artifacts }
         Triggers:
           - ProviderType: CodeStarSourceConnection
             GitConfiguration:
               SourceActionName: Source
               Push: [{ Tags: { Includes: ["probe-*"] } }]
         Stages:
           - Name: Source
             Actions:
               - Name: Source
                 ActionTypeId: { Category: Source, Owner: AWS, Provider: CodeStarSourceConnection, Version: "1" }
                 Configuration: { ConnectionArn: !Ref ConnectionArn, FullRepositoryId: devbasex/nd-factory, BranchName: main, DetectChanges: "false" }
                 OutputArtifacts: [{ Name: Source }]
           - Name: Hold
             Actions:
               - Name: Hold
                 ActionTypeId: { Category: Approval, Owner: AWS, Provider: Manual, Version: "1" }
   ```

2. `main` の先頭より前のコミットに、試しのタグを付けて送る。先頭に付けると、どちらを取ったか見分けられない

   ```bash
   git push origin "$(git rev-parse origin/main~1):refs/tags/probe-1914"
   ```

3. 起動した実行の `artifactRevisions[].revisionId`（`aws codepipeline get-pipeline-execution`）を、タグの指すコミットと比べる
4. 試しのタグを消し、バケットを空にしてスタックを消す。タグの固定のルールセットを作った後は消せないので、必ずその前に済ませる

| 結果 | 本番のパイプラインの形 |
| --- | --- |
| タグの指すコミットと同じ | [上の形](#商用の本番のパイプライン) のまま作る |
| `main` の先頭 | 準備の段が、取った中身を使わず、公開のリポジトリから最新のリリースのタグの指すコミットを取る。反映の直前の検査は、このコミットを見る。検証環境と切り替えの手順は変わらない |
| 起動しない | 接続の設定を見直す。直らなければ設計を見直し、もう一度承認を受ける |

## NDF に頼むこと

devbasex/ai-plugins に起票した。1 と 2 は NDF 12.7.0 に入った。残る 3 は切り替えを止めない。

| # | 頼むこと | 今の扱い |
| --- | --- | --- |
| 1 | `ndf run --release` に、出すコミットを渡せるようにする。渡さなければ、先頭でなく、必須の検査がすべて通った最も新しいコミットを選ぶ | 入った（devbasex/ai-plugins#7020）。[リリースの手順](#リリースの手順) のとおり `--commit` で渡す |
| 2 | `ndf run` の続きが、GitHub で移した PR の宛て先に従う | 入った。切り替えの順 3-4 では、PR の宛て先だけを移す。まだ PR の無い止めた実行は、記録の `base` を `main` に直す |
| 3 | `trunk` で、最新の取り込みを求めないマージ（`merge.method: direct`）を書けるようにする。今は `strict` かマージキューしか書けない | `strict` のままにする。`ndf run` のマージはこの値を見ないので動く。手で打つ `ndf ci merge` は、ルールセットと食い違うと言って止まるので、`main` へは `ndf run` で入れる |

## 作る順

1〜3 は 2026-12-23 までに済み、4 は切り替えの後に行った。

| 順 | 作るもの | 待つもの |
| --- | --- | --- |
| 1 | タグの指すコミットの確かめと、NDF への起票 | この設計の承認 |
| 2 | 切り替えの PR。設定・CI・まとめの文書・開発の決まり・設置の案内・文書を 1 本で変える。分けると、間で NDF と CI の宛て先が食い違う | 1 |
| 3 | 切り替え（[手順](#切り替えの手順)の 1〜5） | 2 と、残る 3 つの承認 |
| 4 | 使わなくなった非公開の漏れの検査を消す PR（[#1979](https://github.com/devbasex/nd-factory/issues/1979)） | 3 |

切り替えの後、マージまでの中央値と、取り込みなしでマージした PR の割合を 3 日測り、[なぜ変えるか](#なぜ変えるか) の値と比べて Issue に書く。

## 確かめていないこと

| 項目 | 違ったときに起きること |
| --- | --- |
| タグで始まった実行が取るコミット | [上の表](#タグの指すコミットの確かめ) のとおり、本番のパイプラインの形が変わる |
| 試しのテンプレートは、まだ AWS で動かしていない | スタックの作成が失敗し、自動で戻る。直して作り直す |
| 管理者のロールの迂回で、`ndf run --release` がタグを送れる | タグの push が断られ、Release は作られない。迂回できる主体を直す |
| `ci` を手動で起動した直後の `ndf run --release` が、まだ始まっていない検査を待つ | 「検査が無い」と止まる。何も作られないので、`ci` の成功を待って打ち直す |
| `ndf run` の記録の宛て先を手で直して、続きが動く | その Issue だけ `ndf run` を始めからやり直す |
