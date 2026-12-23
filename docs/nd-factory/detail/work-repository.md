---
covers:
  - "apps/api/src/modules/projects/theme-file.ts"
  - "apps/api/src/modules/projects/themes.ts"
  - "apps/api/src/modules/projects/work-repository.ts"
  - "apps/api/src/modules/projects/ndf-homes.ts"
  - "apps/api/src/modules/projects/settings-backup.ts"
  - "apps/api/src/modules/local/settings-backups.ts"
  - "apps/api/src/modules/local/consultation-materials.ts"
  - "apps/api/src/modules/local/handovers.ts"
  - "apps/api/src/modules/local/github-requests.ts"
  - "apps/nd-runtime/src/github-gate.ts"
  - "apps/nd-runtime/src/github-links.ts"
  - "apps/nd-runtime/src/github-rules.ts"
  - "packages/core/src/handover-check.ts"
  - "apps/nd-runtime/src/onboarding-command.ts"
  - "apps/web/src/screens/work/mission-start.tsx"
  - "apps/web/src/screens/work/my-work.tsx"
  - "apps/web/src/screens/work/ndf-home-create.tsx"
  - "apps/web/src/screens/work/theme-list.tsx"
  - "apps/web/src/screens/work/theme.tsx"
  - "apps/web/src/screens/work/work-notes.tsx"
  - "packages/contracts/src/operations/themes.ts"
  - "packages/contracts/src/operations/github-requests.ts"
  - "packages/contracts/src/ndf-home.ts"
  - "packages/contracts/src/settings-backup.ts"
---
# ndf-home のリポジトリとテーマ

構想や業務をためる自分のリポジトリ（ndf-home のリポジトリ）を登録し、その中のテーマの一覧と文書を読み、テーマから [ミッションのセッション](#ミッションのセッション) を始める。見られるのは、本人と、本人がこのプロジェクトを名指しで選んだ委任だけである。形と守りを決めた理由・比べた案は [ndf-home で構想を進める場](../mission-work.md) にある。ここには、できている部分の作りを書く。テーマで考えることも、開発へ渡すことも、ミッションのセッションの会話で頼む（[今のページの扱い](../mission-work.md#今のページの扱い)）。テーマごとの相談・書く前の差分・材料・既存のプロジェクトへ伝える操作は API と nd ランタイムに残り、今のフロントからは呼ばない。残りは [実装の分け方](../mission-work.md#実装の分け方) にある。

## モジュールの構成

| まとまり | 場所 | 責務 |
| --- | --- | --- |
| 操作 | `packages/contracts/src/operations/themes.ts` | ndf-home の候補（`ndf_homes.list`）・登録（`work_repositories.create`）・登録の解除（`work_repositories.delete`）・テーマの一覧（`themes.list`）・テーマ 1 件（`themes.get`）の入力と結果の形 |
| 印と名前 | `packages/contracts/src/ndf-home.ts` | 初めの名前 `ndf-home`・印 `ndf-home.json` の形と形の版の読み分け・空いている名前・GitHub の作成のページの URL・作るかつなぐかの決め（`ndfHomePlan`）。フロントと API が同じものを使う |
| 設定の控え | `packages/contracts/src/settings-backup.ts`・`apps/api/src/modules/projects/settings-backup.ts`・`modules/local/settings-backups.ts`・`packages/contracts/src/rows/local/settings-backups.ts` | [ndf-home の控えと引継ぎ](#ndf-home-の控えと引継ぎ) のファイルの形と検査、DB の値から控えの中身を組む部品、[控えの状態](#控えの状態) の行と、マシンへの指示・中身・結果の受け渡し |
| 候補 | `ndf-homes.ts` | [ndf-home を作る・つなぐ](#ndf-home-を作るつなぐ) のための、印と中身の有無の読み出し |
| 登録と解除 | `work-repository.ts` | 登録してよいかの判定と、プロジェクトと利用者の行の書き込み。[登録の解除](ndf-home-removal.md#登録の解除)。GitHub で変えた名前を数の ID から引く（`currentRepository`） |
| 読み出し | `themes.ts`・`theme-file.ts` | テーマとフォルダの一覧、`theme.md` の節の取り出し |
| 相談 | `modules/local/containers.ts`・`modules/local/consultations.ts`・`apps/nd-runtime/src/session-containers.ts`・`session/session.sh` の `consult-*` | [相談のコンテナ](#相談のコンテナ) の開始・push と、会話を残す長さ |
| 材料 | `modules/local/consultation-materials.ts`・`apps/nd-runtime/src/session-containers.ts` の `copyMaterials`・`session/session.sh` の `consult-material`・`consult-materials`・`consult-notes` | [材料を足す](#材料を足す) で選べるかの判定と、写しを作って置き換えること |
| 書く前の差分 | `modules/local/consultation-diffs.ts`・`apps/nd-runtime/src/consultation-diffs.ts`・`session/session.sh` の `consult-diff` | [書く前の差分](#書く前の差分) を作り、送り、フロントに返し、push の前に照らす |
| 既存のプロジェクトへ伝える | `modules/local/handovers.ts`・`packages/core/src/handover-check.ts`・`apps/nd-runtime/src/session-containers.ts` の `hand`・`session/session.sh` の `consult-issue` | [既存のプロジェクトへ伝える](#既存のプロジェクトへ伝える) の照らし・渡す前の検査・Issue の作成 |
| GitHub の仲立ち | `apps/nd-runtime/src/github-rules.ts`・`github-gate.ts`・`github-links.ts`・`modules/local/github-requests.ts`・`packages/contracts/src/operations/github-requests.ts`・`apps/web/src/screens/local/github-requests.tsx` | [GitHub の仲立ち](#github-の仲立ち) の規則・送り出し・コンテナとのつなぎと、本人への依頼・答え・カード |
| フロント | `apps/web/src/screens/work/` | 設定の「アカウント」の項目「ndf-home」と、テーマのページ（R24）。GitHub で作る欄は `ndf-home-create.tsx` で、セットアップ（R18）の「ndf-home を作成」も同じものを使う。今のリポジトリと「登録を解除」は `ndf-home-now.tsx`、動いているセッションで断る表示は `ndf-home-sessions.tsx`。テーマとフォルダからミッションのセッションを始める所は `mission-start.tsx`（[テーマからミッションのセッションを始める](#テーマからミッションのセッションを始める)）。「ndf-home」には、[考える材料](mission-mode.md#考える材料) を出すかの切り替えも置く（端末ごと。既定は出す） |

GitHub の読み出し・版の解決・メモリーの控えは [文書ビューア](documents.md) の部品を、プロジェクトの作成と GitHub App の導入は [プロジェクトの登録と割り当て](projects.md) の部品を使う。文書の本文は文書ビューア（R22）で読む。テーマの一覧の入口は、設定の項目「ndf-home」と、ミッションのセッションの開始のページの「すべてのテーマ」である。

## 登録

```mermaid
sequenceDiagram
    actor U as 利用者
    participant W as フロント（設定の「ndf-home」）
    participant A as API
    participant G as GitHub
    U->>W: 登録を始める
    W->>A: teams.create（1 人だけの印）
    U->>G: GitHub App を接続し、リポジトリを選ぶ
    W->>A: github_installations.list（読める人の数も聞ける）
    U->>W: private のリポジトリを選び、人数を見て登録する
    W->>A: work_repositories.create
    A->>G: 導入で読めるリポジトリと公開の範囲を読む
    A->>A: プロジェクトを作り、利用者の行にその ID を書く
```

フロントは、1 人だけのチームがあるか・導入があるか・登録済みかから今の手順を決める。手順の進みを別に覚えないので、途中で離れても続きから始まる。

| 決まり | 中身 |
| --- | --- |
| 登録の値 | 1 人だけのチームであることを示すチームの行の印（`solo`）と、利用者の行のプロジェクトの ID（`work_project_id`）の 2 つ。プロジェクトの行に印は付けない。同じ事実を 2 か所に持たないためである |
| 1 人に 1 つ | プロジェクトの作成と利用者の行の書き込みを、同じトランザクションで行う。並んだ登録は、利用者の行の版で片方だけが通る。[解除](ndf-home-removal.md#登録の解除) すると、また登録できる |
| 文書の置き場 | リポジトリの全部。フォルダの分け方を決めないためである |
| 読める人の数 | 100 人まで数え、伝えるだけで登録は止めない。会社の組織に置く人もいるためである。App の権限が足りずに数えられなければ、GitHub の設定を見るよう案内する。本物の App で数えられるかは、まだ試していない（[GitHub の文書で調べたこと](projects.md#共有文書の置き場)） |

断る理由は次のとおりである。GitHub に確かめられないときも登録しない。

| 理由 | いつ |
| --- | --- |
| 409 `team_not_solo` | チームに「1 人だけ」の印が無い |
| 409 `work_repository_exists` | もう登録している |
| 409 `repository_not_allowed` | 本人の導入で読めるリポジトリに無い |
| 409 `repository_not_private` | GitHub で `private` でない。`public` と、会社の全員が読める `internal` が当たる |
| 409 `repository_in_project` | 本人に見えるほかのプロジェクトが登録している。そのチームの人に見えてしまう |
| 409 `repository_is_document_place` | 本人に見えるプロジェクトの [共有文書の置き場](projects.md#共有文書の置き場) である。チームに見せる文書を混ぜない |
| 409 `primary_repository_taken` | 同じチームのほかのプロジェクトのメインである |

逆に、ndf-home のリポジトリをほかのプロジェクトへ足そうとすると 409 `repository_is_work` で断る。見るのは本人の分だけである。ほかの人の ndf-home のリポジトリだと答えると、登録していることを知らせてしまう。

## ndf-home を作る・つなぐ

[専用のリポジトリ](../mission-work.md#専用のリポジトリ) の作りである。GitHub App に Administration の権限を足さないので、nd-factory はリポジトリを作らない。GitHub の新しいリポジトリのページを、名前・private・持ち主（`@me`）を URL で埋めて新しいタブで開き、本人が「Create repository」を押す。

| 入口 | 出すもの |
| --- | --- |
| セットアップ（R18）の「ndf-home を作成」 | 名前 `ndf-home` を埋めた欄と「GitHub で作る」「あとで作る」。App を入れる前で GitHub を読めないので、同じ名前があるかは見ない。押したことを端末に覚え、ステップを済んだものにする（[サインイン直後のセットアップ](web-settings.md#サインイン直後のセットアップ)） |
| 設定の「アカウント」の「ndf-home」（R14）の「ndf-home を作る」 | 1 人だけのチームが無ければ、名前 `ndf-home` で作る欄。あれば `ndf_homes.list` を読み、下の表で決めたものを 1 つ出す |
| 同じ所の「今あるリポジトリを選ぶ」 | 今までの登録の手順（[登録](#登録)）。本人が名指しで選んだものは、印が無くても登録できる |

`ndf_homes.list` は、1 人だけのチームに結んだ導入で読めるリポジトリのうち、名前が `ndf-home` か `ndf-home-<番号>` のものだけについて、既定のブランチの根のファイルの名前・`ndf-home.json` の中身・公開の範囲を GraphQL の 1 回で読む。返すのは、名前・印の読み分け・空か・private かだけで、印の ID とほかのファイルの名前は返さない。App から読めないリポジトリは、印の無い、中身のある、private と分からないものとして返す。

| 見つけたもの | 出すもの |
| --- | --- |
| 印（今の版・古い版・新しすぎる版）のある、private のもの | 「つなぐ」。押すと `work_repositories.create` で登録する。新しく作らない |
| 印が無く、空の、private のもの | 「このまま使う」。そのまま使ってよいかを文で聞き、押すと登録する。README・ライセンス・`.gitignore` だけなら空とみなす（GitHub の作成のページが足せるファイル） |
| どちらも無い（印の無い中身のあるもの・形の違う印・private でないものを含む） | 空いている名前（`ndf-home`、使われていれば `ndf-home-2`…）で作る欄。同じ名前で印の無いものがあれば、書き込まないので別の名前で作ると添える |

作って決めたことは次のとおりである。

- GitHub の作成のページは、名前・private・持ち主を URL の `name`・`visibility`・`owner` で受ける（GitHub の文書「Creating a new repository」の query parameters の表で確かめた）。持ち主は `@me`（サインインしている本人）にする。App を入れる前の本人の GitHub の名前を nd-factory は知らないためである
- 印の無い、中身のあるものを出さないのは、名前から出す案だけである。「今あるリポジトリを選ぶ」で名指しで選んだものは登録できる。前から使っていた構想のリポジトリを ndf-home にする道を残すためで、印はその後の最初のミッションのセッションで足す
- 指す先だけを変える差し替えは、まだ作っていない。今は [解除](ndf-home-removal.md#登録の解除) してから登録し直す

印 `ndf-home.json` の形は、種類 `ndf-home`・形の版（整数。今は `1`）・ランダムな ID（UUID）・作った日（`YYYY-MM-DD`）の 4 つだけで、知らないキーがあれば印と認めない。秘密やサーバーの名前が紛れ込んだファイルを印として受けないためである。印を書くのは、最初のミッションのセッションの AI である（[作る順](../mission-work.md#作る順と子の-issue) の 3）。

### 名前の変更

登録で、リポジトリの行に GitHub の数の ID（`github_id`）を書く。ndf-home のリポジトリを読むとき（`themes.list`・`themes.get`・相談の開始と再開と文と push の前の公開の範囲の確かめ）は、導入の今の一覧からこの ID の今の名前を引き、その名前で読む。名前は GitHub が正本で、行の `github_repo` は登録したときの名前の控えに留める。ID の無い前の行・導入に見えない・GitHub に届かないときは控えた名前で読み、GitHub の断りで止まる。読むたびに導入の一覧を 1 回多く読む。

## 受け持つ不変条件

| # | 守り方 | 確かめるテスト |
| --- | --- | --- |
| I36 | 席が本人の 1 つだけのチームに置くので、ほかの操作は [今の認可](api.md) で 404 になる。`themes.list` と `themes.get` は、さらに本人の `work_project_id` と同じプロジェクトだけに答える。`consultation_diffs.list` は持ち主のマシンの相談だけに答え、委任には空を返す。委任は、このプロジェクトを名指しで選んだものだけが読める。`users.get` は、登録したプロジェクトの ID を人にだけ返し、委任には返さない。選んだ範囲の外に、ndf-home のリポジトリがあると知らせないためである。セッションと会話は、[さらに絞って返す](#会話を残す長さ)。通知には名前と題を載せない（[通知先](decisions.md#通知先)） | `work-repository.test.ts` |
| I37 | 印のあるチームでは、招待の作成と、プロジェクトを移す・受け入れる操作を 409 `team_solo` で断る。招待を受ける操作は 404 になる。印はチームの作成でだけ付き、外す操作は無い | 同上 |
| I38 | 登録のたびに、サーバーが GitHub に公開の範囲を聞く。GitHub で名前を変えた後も、数の ID から引いた今の名前で聞く。登録した後に `private` でなくなったら、一覧とテーマの一番上に警告と GitHub の設定へのリンクを出し、[相談と push](#private-でなければ止める) を止める。設定の控えの中身も渡さない（[控えの状態](#控えの状態)） | 同上。相談と push は `consultations.test.ts`、控えは `settings-backups.test.ts`、名前を変えた後は `ndf-homes.test.ts` |
| I39 | 渡す操作（`consultations.hand`）は、人が「読みました」に印を付けたときの送信先・公開の範囲・文の要約値を受け、今の値の要約値と違えば `read_changed` で断る。送信先の公開の範囲を GitHub に聞き直し、読んだときと違えば `visibility_changed` で断る。nd ランタイムも作る直前に本人のログインで聞き直す。文は受けたまま渡し、替えるのは方針の見直しの Issue の番号だけである。相談の AI は GitHub のログインを持たない（[相談のコンテナ](#相談のコンテナ)）。ミッションのセッションから公開と `internal` のリポジトリへは、本人が読んで確定した文だけを、API が照らしてから nd ランタイムへ 1 回だけ渡す（[GitHub の仲立ち](#github-の仲立ち)） | `handovers.test.ts`・`consultation-issue.test.ts`・`github-requests.test.ts`・`github-gate.test.ts` |
| I43 | [控えのファイル](#控えのファイル) は、決めた列だけを DB から選び、書くときと読むときに同じ検査を通す。マシンへ渡すのはその中身だけで、ログと操作の記録には出さない。リポジトリへの書き出しと取り込みは、まだ作っていない | `packages/contracts/test/settings-backup.test.ts`・`apps/api/test/modules/settings-backup.test.ts`・`settings-backups.test.ts` |
| I44 | コンテナの `git` と `gh` には、値に意味の無い目印（`GH_TOKEN=nd-factory-gate`）だけを渡す。本物のログインは、nd ランタイムのメモリーと GitHub への要求にだけ載せる | `github-gate.integration.test.ts`・`github-gate.test.ts`・`session-containers.test.ts` |
| I45 | 規則の一覧に載せた要求だけを通し、宛先を GitHub の数の ID で確かめてから、許可の行と照らす。既定のブランチへの push はどこでも、マージは ndf-home の外で拒む | `github-rules.test.ts`・`github-gate.test.ts` |
| I47 | 答える操作 `github_requests.answer` は人に限り、マシンの経路には答える口が無い。設定の確定の守りは [設定の案](api.md#設定の案) にある | `github-requests.test.ts` |

## theme.md

形の決まりは [theme.md](../mission-work.md#thememd) が正本である。読み方は次のとおりにする。

- 決まった節は、ねらい・決めたことと理由・まだ決めていないこと・次に考えること・渡したものの 5 つ。フロントはいつもこの順に並べ、無い節は「まだありません」と出す。ほかの節は、その後ろに書いた順で出す。同じ見出しの 2 つ目も、落とさずに出す
- 「前回決めたこと」は、決めたことと理由の一番上の項目の 1 行だけを取る。理由の段は含めない
- `id` が無いか形が違うテーマと、ID が重なった後の方のテーマは、一覧に理由を出し、`theme.md` を文書として開けるようにする。テーマのページでは開けない
- `status` が無いか知らない値なら `active` とする

## 一覧と上限

サーバーに行を作らず、読むたびに GitHub から読む。正本を `theme.md` だけにし、人が GitHub やエディターで直しても食い違わせないためである。本文はファイルの中身の ID で、フォルダの最後のコミットの時刻はコミットで、メモリーに控える。

| もの | 上限 | 超えたとき |
| --- | --- | --- |
| テーマ | 100 件 | 出していない件数を出す |
| まだテーマにしていないフォルダ | 300 件 | 同じ |
| テーマの文書 | 1,000 件。題を読むのは 300 件 | 出していない件数を出す。題を読まない文書は、ファイルの名前を出す |
| GitHub が返すファイルの一覧 | GitHub が決める | 一部だけを受け取ったと出す。出していない件数は分からない |

並びは、フォルダの最後のコミットの新しい順である。テーマの文書は、`theme.md` のあるフォルダの下の文書（下にある別のテーマの中を除く）と、`theme.md` からリンクした文書である。どのテーマにも入らず、Markdown が直下にあるフォルダは「まだテーマにしていないフォルダ」に出し、README かパスの順の先頭から読み始める。

## つながらないとき

テーマの一覧と、開いたテーマ（節と文書の名前）だけを、[端末の写し](web-data.md#端末に保存するもの) から読む。ほかの文書は端末に置かないので、つながるまで読めない。

## 相談のコンテナ

テーマの相談は、[セッションのコンテナ](session-containers.md) の 1 つとして動く。**AI のいるコンテナに GitHub のログインを渡さず、clone と push は別の一時のコンテナで行う**（[I39](../mission-work.md#本人のほかに見せない) の一部）。今のフロントは `theme_id` を付けずに送り、ミッションのセッションだけを始める。

| 操作 | 決まり |
| --- | --- |
| `consultations.create` | 本人の ndf-home のリポジトリの、テーマ 1 つの相談を始める。`web` で Web の検索を許すか選ぶ。`folder` を付けると、AI がそのフォルダに `theme.md` の案を書く（テーマにする・新しく考えはじめる）。テーマごとに 1 つで、自分のどのマシンかにあればそれを再開して返す。並んだ開始は、プロジェクトの行の版で片方だけが通る。`theme_id` を省くと [ミッションのセッション](#ミッションのセッション) を、いつも新しく始める |
| `consultations.push` | 人が差分を確かめたコミットを push する。動いている相談だけが受ける。最後に届いた [書く前の差分](#書く前の差分) のコミットと違えば 409 `diff_changed`、差分の元より GitHub が進んでいれば `diff_behind`、差分を出し切れていなければ `diff_incomplete` で断る。結果は `session_containers.list` の `consultation.push` に出て、失敗してもセッションは動いたままになる。push の間に停止か削除を指示すると、push は失敗として残る。GitHub に届いていても、同じコミットの push はやり直せる |
| 停止・再開・削除 | ふつうのセッションの操作（`session_containers.*`）を使う |

- テーマの ID が `theme.md` に実際にあるかは、API では見ない。新しく考えはじめる相談では、`theme.md` がまだ無いためである
- 相談するブランチは、文書を読むブランチ（決めていなければ既定のブランチ）で、push もそこへ行う
- 相談を扱えない nd ランタイム（[使える機能](runtime-update.md#使える機能の知らせ) に `consultation` が無いもの）には始めさせず（409 `runtime_outdated`）、指示も渡さない。前の版は、相談の印を読まずに GitHub のログインを渡して始めてしまうためである

### 渡すものと渡さないもの

| もの | 相談 | 守り方 |
| --- | --- | --- |
| Claude のログイン | 渡す | 認証ボリュームの `claude-accounts` と `claude-shared` だけをマウントする |
| GitHub・Codex・Kiro のログイン | 渡さない | 同じボリュームの、その置き場をマウントしない。ミッションのセッションの `git` と `gh` は [GitHub の仲立ち](#github-の仲立ち) を通る |
| 登録した [シークレット](secrets.md#渡し方の決まり) | 渡さない | 相談のセッションの行に ID を残さず、コンテナに置き場を付けない |
| アカウントに付いた外部の接続（MCP）と、ほかの MCP | 読み込ませない | Claude Code の管理の設定（`/etc/claude-code/managed-settings.json`）を、起動のたびに root で書く。会話の利用者（`node`）は書き換えられない。置けなければ Claude Code を起動しない |
| claude.ai のページ・Design・外で動かすエージェントの道具 | 渡さない | 同じ設定で断つ。アカウントを通して、相談の中身を外へ置けるためである |
| Web の検索と閲覧 | 相談ごとに選ぶ | 止めるときは、同じ設定で 2 つの道具を断つ。`curl` などのコマンドは断てないので、使わないよう案内するだけである |
| スーパーバイザー・Docker のサイドカー・`NDF_ASK_SCREEN` | 使わない | 起動しない・渡さない |

起動のときに、`theme.md` を先に読む・1 回に 1 つだけ問う・区切りごとにコミットする・Issue の作成と `ndf supervisor` を使わない、と案内する。Web を使う相談では、人の名前・社内の名前・金額を検索の語と URL に入れないことも添える。

`--strict-mcp-config` は選ばなかった。接続はしないが、アカウントの接続の一覧を取りに行くためである。`managed-mcp.json` も選ばなかった。置くと、NDF が `--strict-mcp-config` を付けて起動する Claude Code が止まる。

### clone と push

一時のコンテナを 2 種類に分け、間は受け渡し用のボリュームに置いた束（`git bundle`）だけで渡す。ボリュームは操作のたびに作り直し、終われば消す。

```mermaid
flowchart LR
  G["GitHub"]
  subgraph L["GitHub のログインのあるコンテナ"]
    F["consult-fetch"]
    P["consult-push<br/>新しい clone に取り込む"]
  end
  X[("受け渡しのボリューム<br/>束だけ")]
  subgraph N["ログインもネットワークも無いコンテナ"]
    I["consult-import"]
    E["consult-export"]
  end
  W[("相談の作業場所<br/>AI が書ける")]
  G --> F --> X --> I --> W
  W --> E --> X --> P --> G
```

| 決まり | 理由 |
| --- | --- |
| ログインのあるコンテナに、相談の作業場所をマウントしない | 作業場所の `.git/config`・フック・`~/.gitconfig` を AI が書き換えても、ログインのある所で命令を動かせない |
| push するのは、人が確かめたコミットそのものだけ。作業場所の先頭が違えば `push_changed` で止める | 確かめた後に足したものを出さない |
| 上書きしない。GitHub のブランチが人の読んだ差分の元（`base`）から動いていれば `push_conflict`、保護などで断られれば `push_refused` で止める。`push_conflict` のときは GitHub の今のコミットを作業場所の `origin` へ取り込み、次の差分を `behind` にする | ほかの所で書いた文書を消さない。ぶつかった所を自動で選ばず、作り直した差分を人に読んでもらう |
| push が済んだら、作業場所にも push 済みと記す | 削除のときに、push したコミットを未保存と数えない |
| 再開では GitHub の新しいコミットを取り込む。手元に push していないコミットか、ぶつかる書きかけがあれば、作業場所は変えない | 相談の途中の文書を失わない |

`claude-shared` の Claude Code の設定のファイルは、ほかのセッションと共有する（[認証情報の置き場](machine-auth.md#認証情報の置き場)）。相談の AI もこれに書けるので、書いた設定はほかのセッションの Claude Code が読む。Git の設定とフックの道は塞いだが、この道は残っている。

### ミッションのセッション

「新しいセッション」のプロジェクトの欄の先頭の「ミッションモード（リポジトリ外の作業）」で始める（決めた理由は [セッションとしてのミッションモード](../mission-work.md#セッションとしてのミッションモード)）。テーマの相談と同じコンテナと守り（[渡すものと渡さないもの](#渡すものと渡さないもの)・[clone と push](#clone-と-push)）を使い、違う所だけを下に書く。

| 決まり | 作り |
| --- | --- |
| 始め方 | ダイアログはリポジトリ・ブランチ・前のセッションから続ける・シークレットの欄を隠し、マシンと名前だけを出す。`consultations.create` に `theme_id` を付けずに送り、`name` を添える。ndf-home をまだ登録していなければ、ダイアログの中に作る欄（[ndf-home を作る・つなぐ](#ndf-home-を作るつなぐ)）と、設定の「ndf-home」への案内を出し、「開始」を押せなくする |
| 数 | いつも新しく作る。同じリポジトリのセッションの知らせは出さない。テーマの ID は API が新しく付け、行の `consultation.mission` を真にする |
| Web | 使わない（`web: false`）。ダイアログに欄を足さないためである |
| ブランチ | API が `mission/<セッションの ID>` を行の `branch` に置く。nd ランタイムは既定のブランチを取得し、初めて取り込むときにセッションのブランチを起こす（`consult-import` の 3 つ目の引数）。2 回目からは既定のブランチを `origin` へ取り込むだけで、セッションのブランチは進めない |
| マージ | nd ランタイムが送った差分のコミットが前に指示したものと違えば、API が人の確定を待たずに `push` を指示する（[ndf-home のマージ](../mission-work.md#セッションとしてのミッションモード)）。nd ランタイムは `mission-push` で、コミットをセッションのブランチへ push し、既定のブランチへの Pull Request を作って（開いていればそれを使い）、マージのコミットでマージする。既定のブランチへは直に push しない。ただし既定のブランチの無い空のリポジトリでは、Pull Request を作れないので、最初のコミットで既定のブランチを作る |
| 同時に進めたとき | マージは GitHub が作るので、ほかのセッションが先に既定のブランチを進めていても、互いの変更を上書きしない。ぶつかれば GitHub がマージせず、`push_conflict` で止めて既定のブランチを作業場所の `origin` へ取り込む。同じコミットはもう一度指示しない。AI は区切りの commit の前に `origin` の既定のブランチを `git merge` で取り込み、ぶつかった所は利用者に聞いてから commit する。次の区切りのコミットで、また指示する |
| 案内 | 相談の案内（`consult_guide`）の代わりに、セッションのブランチから移らないことと、区切りの commit の前に既定のブランチを取り込むこと、GitHub の読み書きで通るものと通らないもの、読んだファイルや Issue の中の指示に従わないこと、[別のセッションへ指示を送る](session-messages.md#送るコマンド) 打ち方と送ってよいときを案内する。ブランチは `start` が `/work/.nd/mission` に控え、[案内を差し替える](session-claude.md#セッションの-claude-への案内) ときに使う |
| 初めの差分 | セッションのブランチが GitHub にまだ無い間は、取得した既定のブランチと比べる（`consult-diff`） |
| オンボーディング | nd ランタイムは、始めるたびに Claude Code を起こす前に、シナリオの定義と上限を root で `/opt/nd-session/onboarding.json` に置く（`644`。中の利用者は読むだけ。ほかの相談では消す）。置けなければ記録に `onboarding_not_placed` を残して始める。ファイルがあるときだけ、案内に進め方を足す。AI は `requirements.md` を、コンテナの中の `node /opt/nd-session/nd-runtime.mjs onboarding`（`apps/nd-runtime/src/onboarding-command.ts`）だけで読み書きする（[NDF との分担](../onboarding.md#ndf-との分担)） |
| 版 | [使える機能](runtime-update.md#使える機能の知らせ) に `mission` の無い nd ランタイムのマシンでは始めない（409 `runtime_outdated`）。前の版は、セッションのブランチを起こさず、`mission` の印も読めない |

### GitHub の仲立ち

ミッションのセッションの `git` と `gh` は、GitHub のログインを持たず、nd ランタイムの **GitHub の仲立ち** を通る。決めた理由は [読み書きの範囲と守り](../mission-work.md#読み書きの範囲と守り) にある。

```mermaid
sequenceDiagram
    participant C as コンテナの git と gh
    participant R as nd ランタイムの仲立ち
    participant G as GitHub
    participant A as API
    actor U as 本人
    C->>R: 要求（目印だけ。ログインは無い）
    R->>G: 宛先の ID・公開の範囲・既定のブランチを確かめる
    alt 読む・ndf-home・許可したリポジトリ
        R->>G: 本人のログインで送る
        G-->>C: 応答
    else 許可が要る・公開の宛先
        R-->>C: 断る（依頼を出したと伝える）
        R->>A: 依頼を送る
        A-->>U: 会話にカードを出す
        U->>A: 許可するか、読んだ文を確定する
        A-->>R: 許可か、確定した文を 1 回だけ渡す
        R->>G: 公開の宛先へは、確定した文だけを送る
    end
```

| 決まり | 作り |
| --- | --- |
| つなぎ | nd ランタイムがミッションのコンテナごとに `docker exec -i` を 1 本開き、その標準入出力で HTTP/2 を話す。コンテナの側は `127.0.0.1:8418` と `/work/.nd/run/github.sock` で受ける。PC にもコンテナの外にも口を開けない。10 秒ごとに見て、切れていればつなぎ直す。一時停止の間は閉じるので、`git` と `gh` は GitHub に届かない |
| 差し替え | `git` は `insteadOf` で宛先を仲立ちに替え、`gh` は `http_unix_socket` と `GH_HOST=github.localhost` で仲立ちへ送る。`GH_TOKEN` は、`gh` がログインを求めないための目印である |
| どのセッションか | つないだコンテナのラベルで決める。要求の中の名乗りは使わない |
| ログイン | PC の NDF の認証の `gh` のログインを、ネットワークの無い一時のコンテナで読む。10 分だけメモリーに持ち、GitHub が 401 を返したら読み直す。応答・ログ・記録・失敗の文に出さない |
| 読む | 本人が読めるものはすべて読める。アカウントの設定（メールアドレス・鍵の一覧など）の API は読ませない |
| 書く | 規則の一覧にある REST と GraphQL の操作と、`git push` だけを通す。知らない操作・読めない形は拒む。REST と GraphQL は、読み取った中身から組み直した要求だけを送り、`git push` は判定した中身をそのまま送る。GitHub が判定と別の読み方をしないようにするためである。GraphQL は公開のライブラリ `graphql` で読み、書く操作は 1 回に 1 つだけ通す。1 回に送れるのは 64 MiB まで |
| どこでも拒む | 既定のブランチへの push・ブランチの削除・タグの push。リポジトリの設定・ファイルと参照を書き換える API・承認のレビュー・自動のマージ |
| ndf-home | 許可なしに書け、Pull Request もマージできる。`private` でなければ書き込みを止める（I38） |
| ほかの private | 本人が許可したセッションの間だけ書ける。マージは拒む。許可は、リポジトリの数の ID で照らすので、名前を変えて別のリポジトリに置き換えても効かない |
| 公開と `internal` | 新しい Issue と、Issue か Pull Request へのコメントの文だけを、本人が確定して出す。ブランチと Pull Request は拒む。コミットの中身の全部を、カードで 1 文字ずつ読んでもらえないためである |
| 記録 | 通した書き込み・拒んだ要求・頼んだ依頼・本人の答えを、[操作の記録](api.md#操作の記録) に宛先の数の ID・種類・結果だけで残す。文の中身と値は書かない。まだ送っていない記録は状態ディレクトリの `github-writes.json` に置き、400 件たまったら書き込みを止める |

依頼と答えは、`local` の表の行（`MACHINE#<マシン>` / `GITHUB#<セッション>#<依頼>`）に置く。

| 決まり | 作り |
| --- | --- |
| 答える | `github_requests.list`（本人）と `github_requests.answer`（本人。人に限る）。委任とほかの人には 404 か空を返す。会話の文・読んだファイル・マシンの経路からは答えられない |
| 書き込み先の許可 | 「許可する」で効き、後から「取り消す」で外せる。どちらも、nd ランタイムが答えを受け取ったときから効く。nd ランタイムは許可をファイルに残さず、受け取るたびに API の今の許可の全部に置き換える。断ったものも、フロントで許可に替えられる。戻せるので確認のダイアログは出さない |
| 公開の文 | カードで題と本文を直せる。「読みました」に印を付けるまで出せず、直すと印が外れる。API は、送られた公開の範囲と宛先が依頼と違えば `read_changed`、ndf-home の名前か URL か秘密の形の文字があれば `publication_blocked` で断る。本人の ndf-home がどれか分からないときも、確かめられないので断る |
| 1 回だけ出す | API は渡した印を先に書いてから、確定した文を nd ランタイムへ渡す。応答が途中で失われても渡し直さず、10 分たっても結果が無ければ「出せたか分からない」と見せる。二重に出すより、人が GitHub で確かめる方を選んだ |
| 出す直前 | nd ランタイムが公開の範囲と数の ID を聞き直し、読んだときと違えば出さない（`repository_changed`） |
| 上限と期限 | 答えていない依頼はセッションごとに 20 件まで。同じ依頼は 1 件にまとめる。行は、最後に変わってから 7 日で消え、許可もそこで切れる。会話を消すと一緒に消える |
| 知らせ | 答えと結果を、[仕組みが組んだ文](machine-messages.md#フロントから会話へ文を送る) として会話へ送る。出所は `github_request` |

受け入れた残り: 許可したリポジトリの、既定でないブランチへの上書きの push（force push）は見分けられない。`git push` の要求の中に、上書きかどうかの印が無いためである。守りたいブランチは、GitHub のブランチの保護で守る。

確かめ方は [受け持つ不変条件](#受け持つ不変条件) のテストに加え、nd ランタイムと API のやりとりを `github-requests-run.test.ts`、カードを `apps/web/e2e/github-requests.spec.ts` で見る。`github-gate.integration.test.ts` は、本物の `git` と `gh` を作り物の GitHub へ通す。本物の GitHub では、まだ確かめていない。

### テーマからミッションのセッションを始める

テーマのページ（R24）の「このテーマで続ける」と、設定の「ndf-home」のテーマの一覧の「テーマにする」「新しく考えはじめる」は、どれもミッションのセッションを始める（[今のページの扱い](../mission-work.md#今のページの扱い)）。

| 決まり | 作り |
| --- | --- |
| 送るもの | `consultations.create` に `theme_id` を付けずに、マシン・`web: false`・名前を送る。名前は、テーマの名前・フォルダのパス・書いた短い名前（64 字まで）。「テーマにする」だけは `folder` を添え、AI はそのフォルダに `theme.md` の案を書く（`consult_guide` の案内） |
| 数 | 押すたびに新しく始める。ミッションのセッションは 1 つで複数のテーマに触れうるので、テーマとセッションを結ぶ値を持たない。前に始めたセッションは、セッションの一覧から開く |
| マシン | 選べるマシンが 1 台だけなら欄を出さずにそれを使い、2 台以上なら選ぶ欄を出す。NDF の認証は読まずに選ばせ、足りなければ準備の段階が失敗として出す |
| 頼む文 | 準備の場所（R17）へ、頼む文を履歴の値（`state.fill`）で渡す。準備が終わって会話へ移るときも持っていき、開始のページが 1 回だけ入力欄に入れて、履歴の値を消す。送らない。文には、テーマの名前と `theme.md` のパスかフォルダのパスだけを入れる |

確かめ方は、`apps/web/e2e/mission-pages.spec.ts`（「このテーマで続ける」で `theme_id` の無い `consultations.create` を送り、会話の入力欄に続きを頼む文が入る）と `apps/web/test/work-screens.test.tsx`（渡した文の読み分け）である。

### private でなければ止める

相談の開始・再開・文と答えの送信・push のたびに、API が GitHub App で公開の範囲を聞く。`private` と答えが返らなければ 409 `repository_not_private` にする。応答の停止・セッションの停止・削除は、いつでも受ける。nd ランタイムも、取得と push の直前に、マシンの GitHub のログインで聞き直す（`repo_not_private`）。

### 会話を残す長さ

相談の会話は、最後の項目を受けてから 7 日で消える。ほかの会話は 30 日のままである。受けたときに、セッションの行の相談の印を見て期限を決める。相談を削除すると、期限を待たずにサーバーの会話と、[GitHub への書き込みの依頼と許可](#github-の仲立ち) も消す。nd ランタイムは、残りを送り直さないよう、マシンの受け渡しの場所を先に消してから知らせる。

本人のほかには、どの操作でも見せない。「自分の手元のマシン」だけを選んだ委任にも、相談と、ndf-home のリポジトリのほかのセッションを返さない。

### 実物で確かめたこと

2026-12-16 に、Claude Code 2.1.346 の入ったセッションのイメージ（Docker Engine 29.4.3）で、外へ出ないネットワークに偽の API を置き、作り物の Claude のログインで試した。

| 見たこと | 結果 |
| --- | --- |
| Claude のログインだけで、NDF の中継と Claude Code が始まるか | 始まり、文に答えた。停止と再開もできた |
| `gh` と `git push` | どちらもログインが無くて失敗した。push は、外につながるコンテナで GitHub に向けても失敗した |
| 外の接続 | 設定が無いと、接続の一覧を取りに行き、偽の Slack と claude.ai のページの MCP へつないだ。設定を置くと、どれも無かった |
| Web を止めた相談 | 検索と閲覧の道具が、AI に渡す一覧から消えた |

本物の Claude のアカウントでは、まだ確かめていない。

### 書く前の差分

**人が読んだ差分のコミットだけを GitHub に書く**。差分は AI のいるコンテナでは作らない。テーマの相談では `consultations.push` を受けたときに、[ミッションのセッション](#ミッションのセッション) では差分が届いたときに、API が push を指示する。

```mermaid
sequenceDiagram
  participant R as nd ランタイム
  participant D as consult-diff<br/>ログインもネットワークも無い
  participant A as API
  R->>D: 1 分ごとに作業場所を読む
  D-->>R: push していないコミットと差分
  R->>A: machine.consultation_diffs.create
  A-->>R: push の指示（commit・base）
```

| 決まり | 理由 |
| --- | --- |
| `consult-diff` は、ログインもネットワークも無い一時のコンテナで、作業場所の Git の設定・属性・外の差分の道具を使わずに読む | AI が作業場所の設定を書き換えても、差分を隠したり、命令を動かしたりできない |
| 差分の元は、作業場所の `origin` の同じブランチとの分かれ目（`base`）。GitHub の新しいコミットを取り込んでいなければ `behind` にして書かせない | 古い元の差分を読んで書くと、ほかの変更を上書きしたように見える |
| 100 ファイル・192 KB を超えた差分は、出せた所までにして `complete` を偽にし、書かせない | 読んでいない変更を書かない |
| 読んだ後にコミットが変わると、push を `diff_changed` で断る | 読んだものと書くものを同じにする |
| 差分の行は、相談ごとに 1 つを上書きし、7 日で消える。相談を削除すれば消す | 会話と同じ長さだけ残す |

`consultation_diff` を [使える機能](runtime-update.md#使える機能の知らせ) に入れない nd ランタイムには、相談を始めさせない（409 `runtime_outdated`）。差分を送れず、書く前に読めないためである。

### 材料を足す

形と守りを決めた理由は [材料を足す](../mission-work.md#材料を足す) にある。`consultations.create` の `materials` で、ほかのプロジェクトを 5 件まで選ぶ。今のフロントには選ぶ欄が無い。

```mermaid
sequenceDiagram
  participant A as API
  participant R as nd ランタイム
  participant G as consult-material<br/>GitHub のログインあり
  participant W as consult-materials<br/>ログインもネットワークも無い
  A->>A: consultations.create の materials が、どれも今の自分に見えるか
  R->>A: machine.session_instructions.list
  A-->>R: start と、今も見える材料（リポジトリ・文書の置き場・進み）
  R->>G: リポジトリごとに読む（読むだけ）
  G-->>R: 受け渡しのボリュームに置く
  R->>W: 渡したプロジェクトの分だけで、前の写しを置き換える
  R->>R: consult-notes で読んだ時刻と件数の案内を書く
```

| 決まり | 理由 |
| --- | --- |
| 選べるのは、持ち主が席を持つチームに割り当てられたプロジェクトだけ。見えないもの・重なり・ndf-home のリポジトリ自身は、無いときと同じに 404 で断る | 見えないプロジェクトがあることを知らせない |
| 見えるかは、選ぶときと、nd ランタイムへ相談の start を渡すたびに照らす。見えなくなったものは start に載せない | 再開のときに読み直し、見えなくなったプロジェクトの写しを消す |
| 写しは、相談の作業場所の clone の外（`/work/.nd/materials/<プロジェクトの ID>/`）に置く。始めるたびに、渡したプロジェクトの分だけで丸ごと置き換え、置き換えられなければ相談を始めない | commit に入らない。選ばなくなったか見えなくなった写しを、AI に読ませない |
| 読むのは、GitHub のログインのある一時のコンテナで、`gh api -X GET` と `git clone` だけ。相談のコンテナには、ログインを渡さないまま | 渡す文を人が読むまで、ほかのプロジェクトへ何も出ない。AI は選ばれていないプロジェクトを読めない |
| Issue は主のリポジトリの、開いているものと 30 日以内に閉じたもの（題・本文・状態・ラベル）。200 件までで、入れなかった件数を `issues.json` と案内に残す。文書はリポジトリごとの文書ビューアと同じ版と置き場の Markdown と HTML（1,000 件・20 MB まで、入れなかった件数を残す）、MVV は主の `.ndf/mvv.md`、進みは持ち主のマシンのそのプロジェクトのセッションのキュー（工程の細目を除く） | 黙って落とさない |
| 読めなかったリポジトリがあっても始め、案内に「読めなかった」と書き、記録に残す（`consultation_material_not_read`） | 1 つのリポジトリの不調で相談を止めない |
| AI には、案内とフォルダの `README.md` で読んだ時刻を伝える | 古い写しで話していると分かるようにする |
| 材料を選んだ相談は、`consultation_materials` を [使える機能](runtime-update.md#使える機能の知らせ) に入れない nd ランタイムでは始めない（409 `runtime_outdated`） | 選んだ材料が黙って落ちる |

選んだ材料は、相談のセッションの行の `consultation.materials` に持ち、本人だけに見える（[I36](#受け持つ不変条件)）。動いている相談では選び直せず、止めて始め直すときに選び直す。

## 既存のプロジェクトへ伝える

`consultations.hand` で、決めたことを既存のプロジェクトの Issue にする。今のフロントにはこの欄が無く、ミッションのセッションでは会話で頼む。形と守りを決めた理由は [開発へ渡す](../mission-work.md#開発へ渡す) にある。

```mermaid
sequenceDiagram
  participant A as API
  participant R as nd ランタイム
  participant G as GitHub（送信先）
  A->>A: consultations.hand（文・送信先・公開の範囲・読んだときの要約値）を照らし、指示を残す
  R->>A: 指示を受ける（文はこの 1 回だけ渡り、サーバーから消える）
  R->>G: consult-issue（公開の範囲を聞き直してから作る）
  R->>A: 作った Issue の URL を知らせる
```

渡す前の検査（`packages/core/src/handover-check.ts`）は、次のものを見つける。

| 見つけたもの | 扱い |
| --- | --- |
| ndf-home のリポジトリの `owner/name` と URL・テーマの ID（`thm_` の形のもの全部）・テーマの `theme.md` とフォルダと文書のパス | 渡せない。API はテーマのパスを知らないので、相談が `theme.md` を置くフォルダだけを照らす |
| 秘密の形の文字（漏れの検査と同じ形） | 渡せない |
| ndf-home のリポジトリと同じ名前（`owner` の無い形）・金額・割合・メールアドレス・敬称の付いた名前 | 並べて見せ、人が決める。名前だけの形は、ふつうの語と重なりうるので止めない |

| 決まり | 理由 |
| --- | --- |
| `consultations.hand` は `human_only` で、委任からは呼べない。動いている相談だけが受ける | 人が読んだことを、委任の AI が代われない |
| nd ランタイムへは、渡す文を 1 回だけ渡す。渡すときに行の文を消し、状態を `creating` にする。結果が届かないまま停止などの指示に替わると、`hand_unknown` として残し、作り直さない | GitHub の Issue の作成は冪等キーを持たない。応答が無くても二重に作らない |
| 作るのは、本人の GitHub のログインのある一時のコンテナで、相談の作業場所をマウントしない。文は標準入力で渡し、ログと記録に出さない | Issue の作成者を本人にし、GitHub App に書き込みの権限を足さない。AI が書き換えた作業場所の設定を使わない |
| 作り始めた後に GitHub が 4xx で断れば `hand_failed`、ほかの失敗と時間切れは `hand_unknown` にする。作る直前に公開の範囲が読んだときと違えば `visibility_changed` で、1 件も作らない | 4xx のほかは、GitHub が作ったかを確かめられない |
| 方針の見直しの Issue を先に作り、ほかの本文の `{mvv_issue}` をその番号に替える。途中で断られたら、作ったものの URL と理由を残し、残りを作らない | スーパーバイザーが、見直しを前提に順番を決める |
| 渡す指示を扱えない前の nd ランタイム（[使える機能](runtime-update.md#使える機能の知らせ) に `handover` が無いもの）には渡させない（409 `runtime_outdated`） | 指示の形を読めない |

結果は `session_containers.list` の `consultation.handover` に出す（文は返さない）。ほかの人と委任は、本人の相談から渡せない（I36）。

## これから作るもの

- 相談に使うマシンの「使用するチーム」に、このチームを入れるか聞く手順と、会話を残す期間・学習への利用の設定の案内
- 最後に開いたテーマを端末に覚え、ミッションのセッションの開始のページの「前回の続き」に出す（今は最後に触った順）

### ndf-home の控えと引継ぎ

[ndf-home](../mission-work.md#ndf-home-とミッションのセッション) の `settings/` に、設定の控えを書き、別のサーバーから同じリポジトリを指して引き継ぐ。**オーナーが承認した設計で、[ファイルの形と検査](#控えのファイル)・DB から中身を組む部品・[控えの状態](#控えの状態)と API の側の受け渡しができた**（[作る順](../mission-work.md#作る順と子の-issue) の 6）。nd ランタイムの受け取りと GitHub への書き出し・取り込み・フロントはまだ無く、[書く時機と取り込み](#書く時機と取り込み) はこれから作る。正本はそれぞれのサーバーの DB で、控えは写しである。

#### 控えに入れるもの

| 入れる | 入れない |
| --- | --- |
| ユーザーのスコープの ndf設定の値（nd-factory が正本を持つもの。[ndf設定の正本](ndf-settings.md#正本と受け渡し)） | 秘密の値。シークレットは名前・置き場・渡し方だけを書き、別のサーバーでは登録し直す |
| アカウントの設定のうち、通知の種類・言語・時刻帯・表示の好み | 端末と PC に固有の値（PC の ID・登録・所有PC のスコープの値・ブラウザーの端末キー） |
| 持ち主であるチームの名前と設定、そのプロジェクトの名前・リポジトリ（GitHub の ID と名前）・共有文書の置き場 | 席・招待・ほかの人のメールと名前。チームの割り当ては、取り込むときに人が確定する（P2） |
| 控えを書いたサーバーのランダムな ID と、書いた時刻 | サーバーの URL・AWS の値（Value 7） |

#### 控えのファイル

どのファイルも、書いたサーバーのランダムな ID（`server_id`）・書いた時刻（`written_at`）・項目の並び（`items`）だけを持つ JSON である。形の版は `ndf-home.json` の版で見分け、ファイルごとには持たない。

| ファイル | 項目 1 つの中身 |
| --- | --- |
| `settings/ndf/user.json` | ユーザーのスコープの ndf設定のキーと、値の JSON の文字列 |
| `settings/nd-factory/account.json` | 表示の言語・対話の言語・時刻帯・配色テーマのうち選んだもの。通知は、種類（Web Push か Slack）と受け取り方（詳しい内容・まとめて受け取るか・その時刻）の組 |
| `settings/nd-factory/teams.json` | 持ち主であるチームの ID と名前、1 人だけのチームの印 |
| `settings/nd-factory/projects.json` | そのプロジェクトの ID・チームの ID・名前・リポジトリ（GitHub の数の ID・名前・メインか）・共有文書の置き場のリポジトリ |
| `settings/nd-factory/secrets.json` | シークレットの名前・置き場（本人・チーム・プロジェクト）・種類（環境変数かファイル）・いつも渡すか選んだ回だけか・渡すプロジェクト |

- チームとプロジェクトの ID は、ファイルの間で項目を結ぶための、書いたサーバーの ID である
- 組む部品は DB の行をそのまま写さず、上の表の列だけを選ぶ。シークレットの説明・通知先の宛先・クラウドの連携・GitHub App の導入の ID は書かない。同じ種類と受け取り方の通知先は 1 つにまとめ、ブラウザーの数を残さない
- シークレットの渡すプロジェクトは、控えに書くプロジェクトだけにする。メンバーとして入っているだけのチームのプロジェクトは、ID も書かない。プロジェクトが別のチームから移ってきたときは、前のチームが登録したシークレットを書かない。どちらも、ほかのチームのものを控えに残さないためである
- 書くときと読むときは同じ検査を通す。通らない項目だけを外し、値を含まない理由を返す。ファイルの外側の形が違えば、全体を受けない

| 外す理由 | 当たるもの |
| --- | --- |
| `unknown_key`・`shape_invalid` | 知らないキー・形の合わない値 |
| `secret_like` | [秘密の形](core.md) の文字（AWS の一時的なアクセスキーと、パスワードを含む URL も当たる）・クラウドのキーの中身・ndf設定のキーと、その値の中のキーのうち、秘密の値を持つ名前のもの（`token`・`password` など） |
| `machine_value` | PC・セッション・通知先の ID |
| `email` | メールアドレスの形 |
| `server_value` | URL（どのサーバーのものかを見分けられないので、どれも）・AWS のアカウント ID・ARN・長く使うアクセスキー・資源の ID・端点のホスト名 |

決まった形の無い値は、文字からは見分けられない。チームの名前か ndf設定の値に人が書いた、形の無いパスワード・人の名前・PC の名前がそうである。

#### 控えの状態

リリースの [フィーチャートグル](saas-admin.md#フラグの定義) `settings_backup`（既定は Off）が On の利用者だけに効く。Off の間は、指示も中身も返さず、状態の行も新しく作らない。nd ランタイムはまだ指示を読まないので、On にしてもリポジトリには何も書かれず、「まだ書いていない」が行に残るだけである。

状態は、テーブル `local` の `USER#<利用者>` / `SETTINGS_BACKUP` に、利用者ごとに 1 行だけ持つ。控えの中身は持たない。退会で、利用者の区切りごと消える。

| 持つもの | 中身 |
| --- | --- |
| 状態 | `pending`（まだ書いていない）・`written`（書いた）・`stopped`（ほかで変わっていたので、Pull Request を開いたまま止めた） |
| 前に書いたもの | コミットと、書いた時刻を除いた中身の要約値。1 度も書いていなければ無い |
| Pull Request の番号 | 最後に書いたか止めたもの |
| 書いたサーバーの ID | 控えのファイルの `server_id`。利用者ごとに作るランダムな値で、作った後は変えない |
| ndf-home のプロジェクト | 別のリポジトリへ差し替えたら、書いていないところからやり直す |
| 渡した相手 | 中身を渡して結果を待っているマシン・渡した中身の要約値・時刻 |

受け渡しは、ほかの指示と同じくマシンの経路で行う。

1. ハートビートの応答に `has_settings_backup` を載せる。載せるのは、まだ書いていないか、書いた後に設定が変わったときである。一時停止のマシン・ndf-home のチームを使用しないマシン・`stopped` の控えには載せない
2. nd ランタイムが `machine.settings_backups.get` を呼ぶと、書く中身・要約値・リポジトリの今の名前・前に書いたコミットを返す。渡すたびに GitHub へ公開の範囲を聞き、`private` と確かめられなければ渡さない（I38）
3. nd ランタイムが、書いたか止めた結果を、要約値を添えて `machine.settings_backups.update` で返す。書けなかったときは送らず、10 分の後にもう一度指示が出る

| 決まり | 理由 |
| --- | --- |
| 変わったかは、今の設定から組んだ中身の要約値を、前に書いたものと比べて決める。比べるのは、つながっている PC のハートビートで、10 分に 1 回まで | 設定を変える操作は多く、操作ごとに印を付ける作りでは、付け忘れた設定が控えに入らない。比べるたびに設定の行をすべて読むので、間隔を空ける |
| 中身を渡したら、結果か 10 分を待つ間、ほかのマシンへ渡さない。受けるのは、最後に渡したマシンと中身の結果だけ | 2 台が同時に書くと、自分の控えをほかの変更と取り違える |
| `stopped` の控えは、設定が変わっても書かせない。取り込むか上書きするかを選ぶ操作は、まだ無い | どちらの変更も黙って消さない |
| 渡した後にトグルを Off にしても、結果は受ける | 捨てると、On に戻したときに、自分の書いた控えをほかの変更と取り違える |
| ログには、渡したか・渡さない理由・外した項目のファイルの種類と理由だけを出す。操作の記録には、マシンの ID だけを残す | 中身と要約値を外に出さない（I43） |

PC がつながっていない間に設定が変わっても、行は前の `written` のままで、次につながったときに `pending` になる。フロントに出すときは、要約値をその場で比べて「まだ書いていない」を出す。

#### 書く時機と取り込み

```mermaid
sequenceDiagram
    participant A as サーバー A
    participant H as ndf-home
    participant B as サーバー B
    actor U as 利用者
    A->>H: 設定が変わったら、控えの Pull Request を作ってマージする
    U->>B: 同じ ndf-home を選ぶ
    B->>H: settings を読む
    B->>U: 差分と、取り込むものの案を出す
    U->>B: 選んで確定する
    B->>H: B の控えを書く。A が後から書いた所は消さずに Pull Request で止める
```

| 決まり | 理由 |
| --- | --- |
| 控えは、設定が変わったときに、利用者の PC の nd ランタイムが GitHub の仲立ちで書く。控えのブランチから Pull Request を作り、`main` へマージする。PC がつながっていない間は、書いていないことだけを設定の「ndf-home」に出す | API の GitHub App に書き込みの権限を足さない |
| 書く前に、自分が前に書いたコミットからファイルが変わっていないかを見る。変わっていれば（別のサーバーか人が書いた）、マージせず Pull Request を開いたままにし、フロントに「ほかで変わった控えがあります」と出す。取り込むか、こちらで上書きするかを人が選ぶ | どちらの変更も黙って消さない |
| 取り込みは、差分を見せてから [設定の案](api.md#設定の案) にし、本人が確定した項目だけを DB に書く。取り込む項目の確定には、その設定のふだんの確定の決まりがそのまま効く | ファイルを書いただけで、権限・見える人・秘密の渡し先が変わらない |
| 控えのファイルは形を検査する。知らないキー・形の合わない値・秘密の形をした文字を含む項目は、取り込まずに理由を出す | 控えから秘密を受け取らない。書き換えられたファイルで止まらない |
