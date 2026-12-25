# ミッションモードの制約を外す（設計）

[ミッションのセッション](mission-work.md#セッションとしてのミッションモード) で、Claude ができることをすべてできるようにする設計である。ndf と nd-factory が足した「できない・断る・人の確定を待つ・使わないよう案内する」を外す。nd-factory が回す開発（B）のための機能で、依頼は [#2392](https://github.com/devbasex/nd-factory/issues/2392) にある。

**できているのは、次のものだけである。** 残りの今の動きは [ndf-home のリポジトリとテーマ](detail/work-repository.md) にある。[作りの Issue](#作りの-issue-の分け方) が終わるごとに、そちらを書き直す。開発のセッション（チャットモード）の決まりは変えない。

- 順 1: [アカウントのシークレットをすべて渡す](#アカウントのシークレットをすべて渡す) 所
- 順 6: GitHub・Codex・Kiro のログインを渡し、直に clone・push・マージする所。[外すものの一覧](#外すものの一覧) の 1・3・4・15・19 行目が当たる
- 順 9: [別のセッションとのやり取り](detail/session-messages.md)。[外すものの一覧](#外すものの一覧) の 12 行目と、11・26 行目のうち `session-messages.ts` の分が当たる
- 順 10 のうち、ミッションの証明を [受ける側](#受ける側でできていること) と、[証明で通る操作](#証明で通る操作) の処理と、API の [発行](#証明の発行) と、nd ランタイムの [受け取りと差し替え](#証明の受け取りと差し替え)。フィーチャートグルで切ってあるので、まだ使えない
- 順 10 のうち、K6 と K7 の操作を [設定の案](#k6-と-k7-の設定の案) として出し、本人が確定する所

## 先に見てほしいこと

外さないものと、塞げない道の全部である。ここに無い制約は、すべて外す。

### 外さないもの

| # | 残すもの | 外せない理由 | だれが決めたか |
| --- | --- | --- | --- |
| K1 | 開発の承認（リリース・設計・取り返しのつかない操作）に AI が答えること | オーナーが「流石にこれは不許可」と決めた。Value 4 も、承認は人だけと定める | オーナー |
| K2 | 本人の権限を超えること | GitHub と nd-factory の権限そのものである。AI だけに掛かる制約ではない | オーナー |
| K3 | 手元の Chrome への拡張機能の導入と最初の接続 | Chrome が、本人の操作を求める | オーナー |
| K4 | Claude のモデル自身が断ること | nd-factory からは変えられない | オーナー |
| K5 | チームとプロジェクトのシークレット・クラウドの連携を渡すこと | 要望に「使えなくてよい」とある | オーナー |
| K6 | プロジェクトの割り当てと、見られる範囲を変える操作の確定（[9 個](#人に限る操作を-1-つずつ見た結果)）。AI は案まで作り、本人が 1 回押す | MVV の P2 が「必ず人の承認が要る」と定め、MVV のどの項目よりも先に効く。外すには MVV の改訂が要る | **この設計の案** |
| K7 | 消すと戻せない操作の確定（退会・チームの削除・マシンの登録の解除・push していない作業のあるセッションの削除の 4 個） | 共通原則の C3・C4 が人の承認を求め、MVV より先に効く | **この設計の案** |
| K8 | ログインを作る・つなぐ操作（3 個）と、開発のセッションのエディターと端末を開く操作。本人が書いた文としてほかのセッションへ送ること | どれも K1 の抜け道になる。文を送ること自体はでき、送り元の印が付く（[承認の道](#承認に答えられないことの確かめ)） | **この設計の案** |
| K9 | コンテナの中の root の権限と、PC のファイルへの直の道 | 開発のセッションと同じ作りで、同じマシンのほかのセッションと nd ランタイムを分けている。Docker のサイドカーの中では root を使え、PC のファイルは会話に添えて渡せる。手元の Chrome をつないでいる間は、AI がファイルの場所を書いて、ページに渡せる（[受け入れた危険](detail/browser-extension.md#受け入れた危険)） | **この設計の案** |
| K10 | 公開のリポジトリを ndf-home として登録することと、公開のリポジトリへ設定の控えを書くこと | 構想と設定が、だれにでも見える（P2・Value 7）。登録した後に公開へ変わっても、セッションは止めず、知らせるだけにする | **この設計の案** |

K6〜K10 は、オーナーが「外す」と決めれば設計を直す。K6 と K7 は、先に MVV か共通原則の改訂が要る。

ミッションのセッションの AI の制約ではないので変えないものもある。ndf-home を本人のほかに見せないこと（I36・I37）、設定の控えに秘密の値を書かないこと（I43）、サーバーの会話を 7 日で消すことの 3 つである。

### 塞げない道

承認の答えそのものは塞ぐ。次の道では、**答えを経ずに**承認と同じ結果になる。

| # | 残る道 | 起きること | 狭める方法 |
| --- | --- | --- | --- |
| R1 | 本人の GitHub のログインで、承認を待たずに直にマージする・リリースを作る・ブランチの保護を変える | リリースの承認を通らずに反映される。3 行目で許すと決めたことの裏返しである | GitHub のブランチの保護で、GitHub App のチェック `nd-factory/approval` を必須にする。チェックを出せるのを、この App だけに指定する。リポジトリの管理者は、保護ごと外せる |
| R2 | NDF のファイルか、セッションの間で共有する Claude Code の設定（`claude-shared`）を書き換え、照合を外す | 開発のセッションの `ndf` が、証拠の無い承認を受ける | R1 と同じチェックが、マージの所で止める。設定の共有は開発のセッションどうしでも同じで、今もある |
| R3 | ミッションの AI の文を受けた開発のセッションの AI が、自分で `--approve` を打つ | 同上 | 文に、承認ではないと書いた印が付く。開発のセッションの AI が自分で打てることは、[受け入れた限界](detail/runner.md#受け入れた限界) である |
| R4 | つないだ Chrome のページから nd-factory の token を取り出し、印の無い要求を送る | K1 の答えは [パスキー](#手元の-chrome-で開いた-nd-factory) で止まる。K6〜K8 のうち答えのほかは、本人の要求と見分けられずに通る | 操作の記録に残る。パスキーを採らなければ、K1 の答えも通る |
| R5 | 本人が、AWS の管理者の鍵や Google のパスワードをアカウントのシークレットに入れる | 運用者なら DB を直に書き換えられる。Google として別にサインインもできる | 渡すのは本人が登録したものだけである |
| R6 | AI が承認のページを開いてパスキーの窓を出し、本人が中身を見ずに触れる | 承認になる | 窓を出すのは本人の端末で、触れるのも本人である |

### オーナーに決めてほしいこと

| # | 問い | 推す案 | ほかの案 |
| --- | --- | --- | --- |
| Q1 | 承認の答えに、パスキー（指紋や顔など、端末の本人確認）を求めるか | 求める。手元の Chrome をミッションのセッションに一度でもつないだ人だけで、ほかの人の手数は変わらない。その人は、開発の承認 1 回につき 1 操作増える | 求めない。印の付いた要求だけを断り、R4 で AI が承認できる道を受け入れる。[前の決定](detail/api.md#フロントの確定で防げないもの) のままになる |
| Q2 | K6 と K7 を残すか | 残す | MVV か共通原則を改訂してから外す |
| Q3 | [開発者モード](local-browser.md#開発者モード) の「承認も技術では止めない」を、ミッションのセッションでは効かせないか | 効かせない。後から出た K1 の決定を採る | 開発者モードの間だけ、K1 の例外にする |

## 新しい形

**ミッションのセッションは、開発のセッションと同じ作りに、3 つを足したものにする。** 足すのは、ndf-home（メインのリポジトリ）・アカウントのすべてのシークレット・ミッションの手順書である。

| 比べること | 今 | これから |
| --- | --- | --- |
| ログイン | Claude・GitHub・Codex・Kiro（開発のセッションと同じマウント） | 変えない |
| GitHub | 本人のログインで直に使う。止めるのは GitHub だけ | 変えない |
| ndf-home | 開発のセッションと同じ `clone`。AI が push・マージする | 変えない |
| Web・MCP・コネクタ・claude.ai の道具 | 断つ | 何も断たない |
| Docker・`ndf supervisor`・`ndf run` | 無し | 有り |
| nd-factory の操作 | 案を書き、本人が確定する | AI が本人の権限で直に行う。K6〜K8 だけが残る |
| 案内 | 守ることの一覧 | 場所と道具の説明 |

前から動いているセッションは、次の再開から新しい形になる。再開では、作業場所を保ったままコンテナを作り直す。push していないコミットは作業場所に残り、AI が自分で push できる。

動きの危なさは、ふつうの Claude Code と同等である。

### 仲立ちとカードを消すか残すか

| 案 | 良い所 | 困る所 |
| --- | --- | --- |
| **使わないものをコードごと消す（採る）** | 規則・カード・一時のコンテナ・テストがまとめて無くなる。ミッションと開発の違いが減る | 仲立ちに戻すには、Git の履歴から戻す |
| 仲立ちを残し、すべて通す設定にする | 変更が小さい | 仲立ちが知らない要求（LFS・releases の添付など）は通らず、「できない」が残る |
| 利用者が選べるようにする | 守りたい人に合う | 新しい制約を足すことになり、2 つの作りを保ち続ける |

## 外すものの一覧

1〜14 は Issue の表の行、15〜30 は数え直しで見つけた行である。数えたのは次の 3 つである。

- コード: `apps`・`packages` の `consultation` と `mission` の分岐（32 ファイル）と、`session.sh` の全部の手順
- 案内の文: `session.sh` の案内、ミッションシナリオの手順書、設計の文書
- NDF 12.11.0: hook の表（`guards.json`）の 24 個と、45 個の Skill の `SKILL.md`（縛りの語で絞り込んで読んだ。参照の文書 `references/` は数えていない）

「消す」は、どのセッションからも使われなくなるコードを指す。テストの場所は、`apps/nd-runtime/test`（nd）・`apps/api/test/modules`（api）・`apps/web/e2e` と `apps/web/test`（web）・`packages`（pkg）と略す。

**1・3・4・5・15・19 の行はできた。** この 6 つの行の「消すコード」と「今の場所」は、外す前の形を指す。このうち API の `missionPushWrites` だけは、前の版の nd ランタイムのために、最後の Issue まで残す。2 の行のうち、nd の `run/areas/github-requests.ts` とテスト `github-requests-run` も、仲立ちと一緒に消した。

### Issue の表の行

| # | 外すもの | 外し方 | 変えるファイル | 消すコード | 直すテスト |
| --- | --- | --- | --- | --- | --- |
| 1 | GitHub のログインと仲立ち（I44・I45） | 開発のセッションと同じ認証の置き場をマウントする。`git` と `gh` の差し替えをやめる | `session-containers.ts`（`CONSULTATION_AUTH`・`createContainer`）・`session.sh`（`start`） | `github-gate.ts`・`github-links.ts`・`github-rules.ts`、`session.sh` の `github_gate_setup` と `github-links` | nd: `session-containers`（ログインが見えることへ逆にする）。`github-gate`・`github-gate.integration`・`github-rules` は消す |
| 2 | 書き込み先の許可・公開の宛先の確定（I39・I47） | 直に書けるので要らない | `local-session.tsx`・`operations/index` | API と契約の `github-requests.ts`、nd の `run/areas/github-requests.ts`、フロントの `github-requests.tsx`、`machine` の経路の対応する操作 | nd: `github-requests-run`、api: `github-requests`、web: `github-requests` は消す |
| 3 | 既定のブランチへの push・ndf-home の外のマージ・ブランチの削除・タグの拒否 | 1 と一緒に無くなる。GitHub の保護だけが止める | 1 と同じ | 1 と同じ | nd: `github-rules` は消す。`mission-git` に、既定のブランチへ push できるテストを足す |
| 4 | Codex・Kiro のログイン | 1 と同じマウントで渡る | `session-containers.ts` | `CONSULTATION_AUTH` | nd: `session-containers` |
| 5 | シークレット | [アカウントのシークレットをすべて渡す](#アカウントのシークレットをすべて渡す) | `session-secrets.ts`・`containers.ts`・`secrets/delivery.ts`・nd の `session-containers.ts`（`SECRETS_TMPFS`）・フロントの `session-secrets.tsx`・`session-control.tsx` | `takesLiveSecrets` の相談の条件、`resumable` の相談の断り | api: `session-secrets`・`mission-sessions`（渡さないテストを逆にする）、nd: `session-containers`、web: `session-control`・`mission-session` |
| 6 | MCP・コネクタ・claude.ai の道具・Design・外で動くエージェント | 管理の設定ファイルを置かず、前に置いたものは再開のときに消す。[#2381](https://github.com/devbasex/nd-factory/issues/2381) のコネクタの選択は、ミッションでは「すべて」にする | nd の `session-containers.ts`・`session.sh` | `consult-settings` | nd: `session-containers`・`run`（管理の設定が無いことへ逆にする） |
| 7 | Web の検索と閲覧 | 6 と同じ。`web` の値は受けても使わない | フロントの `mission-start.tsx`・`theme-list.tsx`・`theme.tsx`、`containers.ts` | 契約と行の `consultation.web`（前の行は読める形に残す） | web: `mission-session`・`mission-pages`、api: `mission-sessions` |
| 8 | Docker のサイドカー・`ndf supervisor`・`ndf run`・Issue の作成 | 開発のセッションと同じ始め方を通す。`NDF_ASK_SCREEN=1` も渡し、中の `ndf` の承認を nd-factory のフロントで受ける | nd の `session-containers.ts`（`startConsultation`）・`session.sh`（`start`）・`session-project.ts` | `startConsultation` の専用の分岐 | nd: `session-containers`・`run`・`sessions` |
| 9 | 設定の変更の確定（I47） | [ミッションの証明](#ミッションの証明) で、AI が API と MCP を直に呼ぶ。設定の案は K6 と K7 だけに残す | `operation.ts`・`authorize.ts`・`setting-plans.ts`・`operations/setting-proposals.ts`・フロントの設定の案のカード | 設定の案の、K6・K7 のほかの種類 | pkg: `core/authorize`・`operations`、api: `setting-plans`・`setting-plans-create`、nd: `setting-plans`・`setting-plans-run`、web: `setting-plans` |
| 10 | 手元の Chrome のサイトの許可・nd-factory と GitHub のページ・Cookie・送信などの案内 | [手元の Chrome](#手元の-chrome-で外すこと) に書く | `cdp-commands.ts`・拡張機能の `guard.ts` と窓・`nd-browser.ts`・`browser-connections.ts`・`session.sh`（`browser_guide`） | ミッションの接続での遮断の規則 | 拡張機能: `guard.spec`（どのセッションの接続でも通る）、pkg: `cdp-commands`、api: `browser-connections`、web: `browser-connection` |
| 11 | ndf-home が `private` でないと止める（I38） | 開始・再開・文の送信・push を止めない。会話の見出しに 1 行だけ知らせる | `containers.ts`・`consultations.ts`・`inputs.ts`・`session-messages.ts`・nd の `prepareAccess` | `repository_not_private` を返す所のうち、登録と設定の控えのほか。`must_be_private` | api: `consultations`・`mission-sessions`・`session-messages`（止まることから、続くことへ逆にする） |
| 12 | 別のセッションとのやり取り（I48） | 本人のどのセッションとも、ミッションのセッションから両方向に送れる。開発のセッションどうしは、今のまま送れない。送る条件の案内を消す。送り元の印は残す（K8） | `session-messages.ts`（API・nd）・`containers.ts`（`sessionNumberLists`）・`session.sh` | `not_mission`・`text_blocked`・`repository_not_private` の断り | api と nd: `session-messages`、web: `session-messages`・`session-message-send` |
| 13 | `consult_guide` の行いの縛り | [新しい案内](#新しい案内) に書き直す | `session.sh` | `consult_guide` の相談の文、`onboarding_guide` の縛り | nd: `mission-git`（案内のテスト）・`session-containers` |
| 14 | NDF の hook と Skill の縛り | [ai-plugins で要る変更](#ai-plugins-で要る変更) と、`NDF_HOOK_OFF` で止める | `session.sh`（`start`） | 無し | nd: `run`（渡す環境変数） |

### 数え直しで見つけた行

| # | 外すもの | 今の場所 | 外し方と直すテスト |
| --- | --- | --- | --- |
| 15 | 取得と push を別のコンテナが行い、AI は commit しかできない | `session.sh` の `consult-fetch`・`consult-import`・`consult-export`・`consult-push`・`mission-push`・`consult-pushed`、nd の `refreshUpstream`・`push`、API の `missionPushWrites` | `clone` と AI の push に替えて消す。nd: `consultation-git` は書く前の差分のテストだけを残し、`mission-git` は直の push のテストへ書き直す |
| 16 | 書く前の差分と、人が読んだコミットだけを書く決まり | `consultation-diffs.ts`（API・nd）・`consult-diff`・`consultations.push` | 消す。api: `consultations`、nd: `consultation-diffs`。差分は、開発のセッションと同じ差分の欄で読める |
| 17 | 人が読んだ文だけを Issue にする「既存のプロジェクトへ伝える」 | `handovers.ts`・`handover-check.ts`・`consult-issue`・`consultations.hand` | 消す。AI が `gh` で直に作る。api: `handovers`、nd: `consultation-issue`、pkg: `core/handover-check` は消す |
| 18 | 選んだプロジェクトの写しだけを読む | `consultation-materials.ts`・`consult-material`・`consult-materials`・`consult-notes` | 消す。どのリポジトリも直に読める。nd: `consultation-materials` は消す |
| 19 | 1 回に 1 つ問う・ブランチを移らない・ぶつかりは必ず聞く・頼まれたことだけ書く・断られたら別の方法を試さない | `consult_guide` | 13 と一緒に消す |
| 20 | 手元の Chrome の案内を渡さない | `session_guide` | 場所と道具の説明だけの案内を渡す。nd: `nd-browser` |
| 21 | 共有文書・承認の行・担当者・再開・Dockerfile・プロジェクトのイメージの案内を渡さない | `session_guide` | 開発のセッションと同じ道具の説明を渡す。nd: `session-containers` |
| 22 | バトラー・計画・キュー・中断した実行の続き・待機モード・止まった後の自動の再開を使わない | `session.sh` の `start`、API の `continueRun`・`orderQueue`、nd の `schedule.ts` と `polls.ts` | 相談の分岐を外す。api: `containers`・`local`、nd: `session-standby-script`・`schedule` |
| 23 | 引継ぎの写しを受けない | `session-handoffs.ts`（API・nd） | 分岐を外す。中身は本人だけに見せる（I36）。api と nd: `session-handoffs` |
| 24 | NDF の設定の取り込み（`ndf_setting_pulls`）を断る・設定の一覧から外す | `ndf-setting-pulls.ts`・`ndf-settings-view.ts` | 分岐を外す。api: `ndf-setting-pulls`、web: `ndf-settings-view` |
| 25 | PC から転送の案に書けるプロジェクトを、選んだ材料と ndf-home に絞る | `secret-scans.ts` の `allowedProjects` | 本人が書けるすべてにする。確定の 1 回も 9 と同じく無くす。api: `secret-scans` |
| 26 | 会話・ファイル・コミットに秘密の値を書かない案内と、秘密の形を見つけて断る検査 | `consult_guide`・`session-project.ts`・`onboarding-command.ts`・`setting-plans.ts` の `hasSecretShape`・`session-messages.ts` の `isBlockedText` | ミッションでは案内も断りも外す。ログと操作の記録に値を書かない決まりは、nd-factory の側の守りなので変えない。nd: `onboarding-command`、api: `setting-plans-create` |
| 27 | 手元の Chrome の接続を、操作の無い 15 分と、つないでから 8 時間で切る | `browser-connections.ts` | ミッションの接続では、セッションが動いている間は切らない。中継の 1 本の長さの上限では、自動でつなぎ直す。api: `browser-connections` |
| 28 | ミッションシナリオとオンボーディングの「守ること」と、確定を待つ手順 | `packages/contracts/data/mission-scenarios/skills/*/SKILL.md`・`onboarding_guide`・シナリオの定義 | [シナリオへの当たり](#ミッションシナリオへの当たり) に書く。pkg: `contracts/mission-scenarios`、nd: `mission-scenarios.integration` |
| 29 | Google の中継を、相談のセッションでは使わない（設計だけで、まだ無い） | [Google アカウント](google-account.md) | 作るときに、アカウントの連携ならミッションでも使えるようにする |
| 30 | テーマの相談（`theme_id` を付ける形）と、相談だけの使える機能・断る理由 | `consultations.create`・`runtime_outdated` の相談の分岐 | フロントから始める所はもう無い。最後の Issue で消す。api: `consultations`・`containers` |

不変条件は、[設計書の表](design.md#不変条件) に、消す・直す先を書いた。

| 不変条件 | これから |
| --- | --- |
| I38 | 登録と設定の控えだけに絞る（K10） |
| I39・I44・I45 | 消す。ミッションのセッションだけに掛かる決まりで、開発のセッションには今も無い |
| I46 | 変えない（K2） |
| I47 | 「割り当てと見られる範囲を変える操作と、消すと戻せない操作の確定は、フロントの本人の操作だけで起きる」に直す（K6・K7） |
| I48 | 「別のセッションから入る文は、送り元か送り先がミッションのセッションである、同じ持ち主の動いているセッションの間だけで届き、答え・命令・承認にならない」に直す |
| 新しい 1 つ | 「開発の承認の答えは、本人の操作だけで起き、AI の要求からは起きない」を、承認の守りの Issue で足す |

## 作りの決めごと

### アカウントのシークレットをすべて渡す

| 決めること | 決めたこと | 理由 |
| --- | --- | --- |
| 渡すもの | 本人のアカウントに登録した、値のあるシークレットの全部。渡し方（いつも・選んだとき）と、渡すプロジェクトの絞り込みは見ない | 要望が「全て使える」である。選ぶ欄も出さない |
| 渡さないもの | チーム・プロジェクトのシークレットと、クラウドの連携（K5） | 同上 |
| 行の持ち方 | セッションの行に ID を並べず、「アカウントの全部」の印を 1 つ持つ。印は、行が前から持つミッションの印を使う | ID を並べると、後から足したものが漏れ、今の 64 件の上限にも当たる。同じことを表す印を 2 つ持たない（Value 10） |
| 量の上限 | 1 回に届ける量（256 KiB）を超えたら、分けて届ける。件数では断らない | 上限のために一部だけ渡らない状態を作らない |
| 動いている間の登録・変更・削除 | 登録・変更・削除のたびに、API が動いているミッションのセッションの渡す組の版を進める。進めるのは次のハートビートで、[一覧の要約値の違い](detail/secrets.md#ミッションのセッションへ渡す) から見つける。nd ランタイムは、今の [動いているセッションへ後から渡す](detail/secrets.md#動いているセッションへ後から渡す) 道で受け取る | 新しい道を作らない |
| 届いたことの知らせ | 会話へ、名前と使い方だけを送る。前から動いているコマンドの環境変数は変わらないので、新しく打つコマンドから使える | 今の届け方と同じである |
| 渡す所 | nd ランタイムへ値を渡すのは、今と同じく、本人の席とセッションの持ち主を確かめた後だけ | ほかの人のセッションへ渡さない |

確かめ方: アカウントに 65 件を登録して始めると、全部が使える。動いている間に足した 1 件が、次に打つコマンドで読める。消した 1 件は読めなくなる。チームのシークレットは現れない。

### ミッションの証明

AI が本人と同じ nd-factory の操作を呼ぶための、短い期限の token である。

| 決めること | 決めたこと | 理由 |
| --- | --- | --- |
| 主体 | 新しい種類 `mission` を `Principal` に足す。持つのは、利用者の ID とセッションの ID である | 人とも委任とも分ける。人として渡すと承認に答えられ、委任として渡すと人に限る操作が全部閉じる |
| 認可 | 本人と同じ範囲を見る。操作の表の新しい印 `missionClosed` のある操作だけを断る | 開く操作でなく、閉じる操作を並べる。後から足した操作は、初めから使える |
| 発行 | nd ランタイムがマシンの経路で頼み、API が、動いているミッションのセッションと持ち主を照らして 1 時間の token を返す。nd ランタイムが期限の前に差し替える | 止めたセッションの token は、長く残らない |
| 使い方 | コンテナの Claude Code に、nd-factory の MCP をこの token で登録する。`curl` からも同じ API を呼べる | 専用のコマンドを増やさない（Value 4） |
| 記録 | 操作の記録に、「ミッションのセッション S12 の AI」と残す | だれの操作かを後から追える |
| 委任を作ったとき | 委任は今も人に限る操作を呼べないので、承認の道にならない | 特別な扱いは要らない |

`missionClosed` の操作は、403 `human_only` で断り、本人が押す場所の URL を返す。

#### 受ける側でできていること

証明を示した要求は、主体 `mission` になる。利用者の ID と、ミッションのセッションの ID を持つ。示された token は、[発行](#証明の発行) のときに残した行と、今のセッションの状態で照らす。

| 決まり | 理由 |
| --- | --- |
| 見える範囲と役割は、本人と同じにする | 本人の仕事を、本人の権限で進める |
| 断るのは、操作の表の印 `missionClosed` のある操作だけ。要求全体を 403 `human_only` で断る。印の一覧は [操作の表の期待](../../packages/contracts/test/fixtures/operations-table.md) にある | 後から足した操作は、初めから使える |
| 印が「要素ごと」の操作は、要素の中身で断るかを決める（`apps/api/src/modules/local/missions.ts`）。本人に見えない要素は、403 でなく 404 にする | 形を変えて開く操作と、消すと戻せない場合だけを断る |
| `session_containers.delete` は、行に残る「保存していないもの」があるか、それを失うと確かめた印（`confirmed`）を付けた要素を断る | 消すと戻せない作業を失うかは、本人が決める（K7） |
| `local_inputs.create` は、問いの ID を付けた要素を断る。ほかの文には、`session_message` の出所と送り元のセッションをいつも付ける。始めるセッションの [最初の文](detail/api.md#最初の文) にも同じ印を付ける | 本人が書いた文としてほかのセッションへ届けない（K8） |
| `session_editors.*` は、ミッションのセッションでないものを断る | 開発のセッションの端末から、承認を打てる（K8） |
| 断った答えの `url` に、本人が押すページの URL を付ける。要素が複数なら、最初の要素のページにする | AI が、本人に開く所を伝えられる |
| [操作の記録](detail/api.md#操作の記録) の行の主体には、利用者の ID とミッションのセッションの ID を残す | どのミッションのセッションの AI が行ったかを、後から追える。監査ログと SaaS 管理の監査ログには「ミッションのセッション S12 の AI」と出す |
| 監査ログでは、本人の記録として扱う。利用者で絞ると当たり、メンバーも自分の分を読める | 委任の記録と同じで、本人が任せた操作である |
| セッションの番号は、本人のマシンの下のセッションの行から、読むときに引く。引けなければ、番号を省いて出す | 記録にはセッションの ID だけが残る。セッションを削除すると番号の行も消えるが、だれの AI の操作かは読めるようにする |
| 冪等キーは、本人の要求と分ける | 同じキーで送っても、本人の要求の結果を AI へ返さない |

##### 証明で通る操作

認可を通った後の、操作ごとの処理である。[開く 70 個](#人に限る操作を-1-つずつ見た結果) のうち、次のまとまりは本人と同じに通る。

- アカウント・チーム・プロジェクト・設定の控え・通知・マシン・運用
- セッション・手元の Chrome への接続・開発コンテナ・NDF の認証と設定
- シークレット。`session_secrets.give` は、チームとプロジェクトのシークレットをミッションのセッションへ渡すときだけ断る

設定の案の一覧（`setting_plans.list`）も、証明の利用者の案を本人と同じに返す。

[受ける側の決まり](#受ける側でできていること) のほかに本人と違う所は、次の 3 つである。

| 操作 | ミッションの証明では | 理由 |
| --- | --- | --- |
| `sessions.delete`（サインアウト） | 409 `state_mismatch` で断る | 証明はサインインのセッションを持たず、取り消すものが無い。成功と答えると、サインアウトしたと誤る |
| `github_installations.*` の流れ | 始めたミッションのセッションだけが続けられる。本人のログインからも続けられない | 人の流れを、始めたサインインのセッションに限るのと同じ守り |
| 委任・上限額・オーガナイザーの 6 個（`delegations.create`・`delegations.revoke`・`spend_caps.update`・`organizers.*`） | 本人も使えない | 操作の処理がまだ無い |

#### 証明の発行

マシンの経路 `/v1/machine/mission_tokens/create` が、セッションの ID・世代・1 回だけの公開鍵を受け、token と期限をその公開鍵で包んで返す。**フィーチャートグル `mission_token` の既定は Off で、Off の間は 404 `feature_disabled` で断る。** 使えるようにするのは「ミッションの証明 6」で、それまでは切っておく。

| 決まり | 理由 |
| --- | --- |
| 発行するのは、頼んだマシンにあり、動いている（`running`）ミッションのセッションだけ。持ち主がチームの席を失ったか、プロジェクトの割り当てが変わっていれば発行しない | ほかの人のセッションと、開発のセッションへ渡さない |
| 証明を受け取れると [知らせない](detail/runtime-update.md#使える機能の知らせ) nd ランタイム（機能の名前は `mission_token`）には発行しない | 差し替えられない版に渡すと、1 時間で切れたままになる |
| 発行できないときは、理由を返さずに null を返す。操作の記録には発行しなかったことだけを、ログには理由も残す | ほかの人のセッションが有ることを伝えない |
| 行（テーブル `local` の `USER#<利用者>` / `MISSION#<セッション>`）は、秘密の SHA-256 と期限だけを持つ。期限が来ると TTL で消える | 行を読まれても、token を作れない |
| 今の証明と、1 つ前の証明の 2 つを、それぞれの期限まで通す | 差し替えの途中の要求と、応答が届かなかった差し替えで、使っている証明を断らない |
| 要求のたびに、セッションとマシンの行も読む。セッションが動いていないか、マシンの登録を解除したか止めていれば、期限の前でも 401 にする | 止めたセッションに残った token を使わせない |
| 止めて再開したセッションでは、別の PC で再開したときも、前の証明を通さない。動いている間の指示で世代が進んだだけなら通す | 前の回に漏れた token を生き返らせない。区切りのコミットの push などで、使っている証明を切らない |
| トグルを Off にしても、発行済みの証明は期限（長くて 1 時間）まで通る | トグルが止めるのは発行だけである。すぐ断つには、セッションを止める |
| 発行したセッションの ID を [操作の記録](detail/api.md#操作の記録) に残す。token は、記録にもログにも出さない | だれのどのセッションへ渡したかを、後から追える |

#### 証明の受け取りと差し替え

nd ランタイムが、フィーチャートグル `mission_token` が On の間だけ行う（`session-mission-tokens.ts`）。Off の間は頼まず、コンテナにも何も置かない。

| 決まり | 理由 |
| --- | --- |
| 始めたとサーバーへ知らせた後に頼み、期限の 15 分前に次の分を頼む。送れなければ 1 分後、発行されないか、置けないか、セッションの世代が分からなければ 5 分後に頼み直す | サーバーは、動いているセッションにだけ発行する。期限までに 2 回やり直せる |
| 頼む相手は、ハートビートの応答ごとに、今動いているミッションのセッションにそろえる | トグルを入れる前から動いているセッションにも届く。ただし `curl` の打ち方の案内は Claude Code を起動するときに渡すので、そのセッションの会話には、次に起動し直すまで載らない |
| 止めるか始め直すときは、先に頼むのをやめ、コンテナから消す。トグルを Off にしたときも、次のハートビートで消す。Off にしたときに消せなければ、記録に `mission_token_not_removed` を残し、消し直さない | 使えない証明を残さない。消せずに残った証明も、長くて 1 時間で切れる |
| 会話の始まる前に宛先を置けなくても、記録に `mission_token_not_placed` を残して会話を始める | 証明が無くても、会話はできる |
| nd ランタイムを起こし直したら、期限を待たずに受け取り直す。状態ディレクトリには、頼んでいるセッションの ID だけを残す | 証明をディスクに書かない |

置き場は、コンテナのメモリの上の `/run/nd-secrets/mission/` である。会話の利用者だけが読める。

| ファイル | 中身 |
| --- | --- |
| `api` | API の origin。会話の始まる前に置く。これがあるときだけ、会話の案内に `curl` の打ち方を載せる |
| `header` | `curl -H @/run/nd-secrets/mission/header` で渡すヘッダ。差し替えのたびに書き替える |
| `headers.json` | MCP の接続に付けるヘッダ。差し替えのたびに書き替える |
| `mcp.json` | nd-factory の MCP の登録の形。ヘッダは `headersHelper` が `headers.json` を読むので、差し替えても変わらない |

**MCP は、登録の形を置くだけで、まだ Claude Code に渡していない。** [端点 `/mcp`](detail/api.md#これから作るもの) がまだ無く、ミッションの管理の設定も MCP を読み込ませない（[順 3](#作りの-issue-の分け方)）ためである。両方ができたら、`session.sh` の `claude` の手順で `--mcp-config` に渡す。

#### 人に限る操作を 1 つずつ見た結果

設計したときの `human_only` は 99 個である（[操作の表の期待](../../packages/contracts/test/fixtures/operations-table.md) から数えた。要素によって人だけのものを含む）。後から足した `machine_session_carry.update` は、印を付けないので開く。印と主体 `mission` と認可は [作ってある](#受ける側でできていること)。証明の [発行](#証明の発行) をまだ切ってあるので、使えるようにはなっていない。

| 扱い | 数 | 操作 | 理由 |
| --- | --- | --- | --- |
| 閉じる（K1） | 1 | `approvals.answer` | 承認の答えである |
| 閉じる（K8） | 3 | `sessions.create`・`login_links.create`・`logins.create` | AI の持つログインを本人に結ぶと、その人として承認できる |
| 形を変えて開く（K8） | 5 | `local_inputs.create`・`local_input_images.create`・`session_editors.open`・`session_editors.close`・`session_editors.extend` | 文は、いつも `session_message` の出所で残し、問いの ID を受けない。エディターと端末は、ミッションのセッションのものだけを開く |
| 案まで作り、本人が確定（K6） | 9 | `projects.create`・`project_transfers.create`・`project_transfers.accept`・`projects.archive`・`invitations.create`・`shared_document_places.update`・`work_repositories.create`・`work_repositories.update`・`work_repositories.delete` | プロジェクトをチームに割り当てる・変える・外すか、見られる人が増える（P2） |
| 案まで作り、本人が確定（K7） | 4 | `users.delete`・`teams.delete`・`machines.delete`・`session_containers.delete` | 消すと戻せない（C3・C4）。最後の 1 つは、push していない作業が無ければ AI が直に消せる |
| 要らなくなり消す | 4 | `consultations.push`・`consultations.hand`・`github_requests.answer`・`github_requests.dismiss` | 2・16・17 行目 |
| 案の確定なので、本人だけ | 3 | `setting_plans.apply`・`setting_plans.import`・`setting_plans.revert` | K6 と K7 の確定に使う。案にしない変更は、元の操作を直に呼べる |
| 開く | 70 | 残りの全部。下の表 | 本人がフロントでできる操作で、承認にも P・C にも当たらない |

開く 70 個の内訳である。

| まとまり | 操作 |
| --- | --- |
| アカウント（7） | `sessions.delete`・`logins.delete`・`allowed_domains.create`・`local_browsers.create`・`local_browsers.update`・`local_browsers.delete`・`spend_caps.update` |
| チーム（6） | `teams.create`・`seats.update`・`seats.delete`・`seats.leave`・`invitations.accept`・`invitations.delete` |
| プロジェクト（6） | `projects.update`・`cloud_federations.update`・`github_installations.start`・`github_installations.verify`・`github_installations.link`・`project_transfers.delete` |
| 設定の控え（2） | `settings_backups.complete_import`・`settings_backups.overwrite` |
| 通知と委任（5） | `notification_targets.create`・`notification_targets.update`・`notification_targets.delete`・`delegations.create`・`delegations.revoke` |
| マシン（7） | `machines.create`・`machine_teams.update`・`machine_concurrency.update`・`machine_runtime.update`・`machine_auto_update.update`・`machine_registrations.create`・`machine_registrations.confirm_code` |
| セッション（13） | `local_inputs.withdraw`・`local_inputs.interrupt`・`session_containers.create`・`session_containers.stop`・`session_containers.resume`・`session_containers.restart`・`session_containers.rename`・`session_runs.continue`・`session_runs.dismiss`・`session_queue_items.dismiss`・`session_queue_order.update`・`session_context_extensions.answer`・`consultations.create` |
| 手元の Chrome と開発コンテナ（4） | `browser_connections.open`・`browser_connections.extend`・`browser_connections.close`・`dev_containers.update` |
| NDF の認証と設定（8） | `ndf_auths.delete`・`ndf_auths.update`・`ndf_auth_logins.create`・`ndf_auth_logins.code`・`ndf_auth_logins.cancel`・`ndf_setting_changes.create`・`ndf_setting_changes.withdraw`・`ndf_setting_pulls.create` |
| シークレット（6） | `secrets.create`・`secrets.update`・`secrets.delete`・`session_secrets.give`・`secret_scans.create`・`secret_transfers.create` |
| 運用とオーガナイザー（6） | `saas_flags.update`・`saas_owners.add`・`saas_owners.remove`・`organizers.create`・`organizers.close`・`organizers.resume` |

- 委任に 404 を返す読み出し（設定の案・NDF の認証の印・手元の Chrome の登録など）も、ミッションの証明では本人と同じに読める
- `secrets.*` の値は、登録と同じく書くだけで、API から読み返せない。値はコンテナのファイルと環境変数で読める
- チームとプロジェクトのシークレットを `session_secrets.give` でミッションのセッションへ渡すことは断る（K5）。開発のセッションへは、本人と同じに渡せる
- 承認の守りは、フィーチャートグルと設定では切れない。SaaS オーナーの AI は `saas_flags.update` を呼べるためである

#### K6 と K7 の設定の案

上の表の K6 と K7 を、AI が [設定の案](detail/api.md#設定の案) として書き、本人が会話のカードで確定する。確定は、フロントのふだんのページと同じ操作を本人の権限で通す（I14・I46）。K6 のうちプロジェクトの作成は、[前からある種類](detail/api.md#プロジェクトを作る案と-github-app-の接続) を使う。

| 種類 | 確定で呼ぶ操作 |
| --- | --- |
| `project_transfer`・`project_transfer_accept` | `project_transfers.create`・`project_transfers.accept` |
| `project_archive` | `projects.archive` |
| `invitation_create` | `invitations.create` |
| `shared_document_place` | `shared_document_places.update`。リポジトリが null なら外す |
| `work_repository_create`・`work_repository_update`・`work_repository_delete` | `work_repositories.create`・`work_repositories.update`・`work_repositories.delete` |
| `account_delete`・`team_delete`・`machine_delete`・`session_delete` | `users.delete`・`teams.delete`・`machines.delete`・`session_containers.delete` |

| 決まり | 理由 |
| --- | --- |
| カードに、対象の呼び名を出す。戻せない変更（K7 の 4 つと、アーカイブ・ndf-home のリポジトリの変更と解除）には、失うものと、元に戻せないことも出す | 本人が、何を失うかを読んでから確定する |
| セッションの削除の案は、push していない作業の数を案の行に残し、カードに出す。数が分からなければ、未保存の変更があれば削除せずに残ると書く | 失う作業を、確定の前に知らせる |
| 案を受けるときは、外へ働きかけない。リポジトリを登録できるかの GitHub への問い合わせ・Cognito の利用者の削除・PC の接続の切断は、確定だけが行う | 案を出しただけで、何かが変わることを防ぐ。マシンの API の関数は、そのための権限も持たない |
| 退会の案を受けるときに確かめるのは、最後の持ち主であるチームが無いことだけである。ほかの理由は確定が断る | マシンの API の関数が触れる行を増やさない |
| 退会の確定は、Cognito の利用者を消す直前に、本人のログインが生きているかを照らし直す | 外へ働きかけるほかの操作と同じ守りにする |
| 退会は、選んだ変更の最後に送る。確定したら、サインアウトしてサインインのページへ移る | 先に退会すると、残りの変更を送れない |

移しの ID は [今の設定](detail/api.md#今の設定) に出さない。AI が移しの受け入れの案を書くには、`project_transfers.list` を読む [ミッションの証明](#ミッションの証明) が要る。証明の [発行](#証明の発行) は切ってあるので、まだ書けない。

#### 案の後に値が変わったとき

[設定の案](detail/api.md#設定の案) のどの種類の [確定](detail/api.md#確定する) にも当たる。

| 決まり | 理由 |
| --- | --- |
| 案の「変える前の値」と今の値を、フロントの操作を呼ぶ前に照らす。違えば、サインインの利用者の削除や PC の接続の切断も行わずに断る。「元に戻す」も同じ順にする | 確定を断ったのに、戻せない処理だけが済むことを防ぐ |
| 違うときは、案を受けるときと同じ、外へ働きかけない呼び方で操作の断る理由を見る。あればその理由を返し、無ければ 409 `state_mismatch` を返す | 見えなくなった対象は、値が変わったことも知らせず 404 にする（I2） |
| 同じ案で先に確定した変更が、残りの変更の「変える前の値」を変えたら、案の行の値と呼び名を新しいものに揃え、残りも確定できるようにする。揃えるのは、アカウントの値（表示名の変更と退会など）と、チームとプロジェクトの名前（名前の変更と、削除・アーカイブ・移管など）である | 本人が同じ案で確定した変更は、ほかでの変更ではない。人の確認の段を足さずに、選んだ変更をすべて通す |
| ほかの値を 1 つの案で 2 回変えるときは、後の変更を `state_mismatch` で断り、カードに理由を出す | 同じ値を 2 回変える案に、使い道が無い |
| 揃えるのは、確定した変更に書いてある項目だけである。対話の言語を選んでいない人が、表示の言語と対話の言語を別々の変更にした案で、表示の言語を先に確定すると、対話の言語の変更は `state_mismatch` で断る。1 つの変更にまとめれば、どちらも確定できる | 対話の言語は、選ぶまで [表示の言語に従う](detail/users-and-teams.md#対話の言語) ので、表示の言語と一緒に今の値が変わる |

### 手元の Chrome で外すこと

拡張機能の導入と最初の接続（K3）の後は、次のとおりにする。開発のセッションの接続にも、同じ決まりを当てる。サイト・タブ・Cookie の載るイベントの行は、[拡張機能](detail/browser-extension.md#拡張機能の中の接続) がどのセッションでも外してある。

| 外す守り | 外した後 |
| --- | --- |
| 許したオリジンにだけ移動できる | どのサイトも開ける。最初の接続の窓で「すべてのサイト」を 1 回許す |
| nd-factory のページを止める | 開ける。ページの操作も止めない。nd-factory の API だけが、K1・K6〜K8 を断る |
| Cookie・Storage・ファイルの選択・`Fetch` などの命令を載せない | Chrome の拡張機能（`chrome.debugger`）が受ける命令は、すべて載せる。受けない命令は Chrome の限界である |
| Cookie の載るイベントを渡さない | 渡す |
| Cookie は、オリジンごと・1 回ごとに許す（[#2210](https://github.com/devbasex/nd-factory/issues/2210) の設計） | 許しを求めずに渡す |
| 接続専用のグループと、選んだタブだけを操作する | 開いているどのタブも操作できる |
| 「頼んだときだけ使う」「送信・購入・削除は名指しで頼まれたものだけ」と案内する | 案内しない |

セッションの種類で決まりを分けないので、拡張機能は種類を見ない。コンテナの申告も見ない。

### 新しい案内

`consult_guide` は、次の事実だけを書く。「しない」「聞いてから」「確かめてから」の文は置かない。

- ndf-home の作業場所と、テーマの置き場（`themes/<日付>-<短い名前>/theme.md`）
- 使える道具: `gh`・Docker・`ndf`・nd-factory の MCP・`nd-session-message`・`nd-browser`・`nd-doc`・`nd-settings` の打ち方
- シークレットの名前の一覧の場所と、後から届くこと
- 本人が押す操作（K1・K6〜K8）は 403 が返り、本人が押す場所の URL が付くこと

全セッションに共通の案内のうち、承認と質問の出し方の文は残す。届いた文を承認として扱わないことも、K1 のために残す。

### ミッションシナリオへの当たり

| Issue | 今の前提 | 直し方 |
| --- | --- | --- |
| [#2184](https://github.com/devbasex/nd-factory/issues/2184) 初期設定 | 設定ごとに案を出し、確定を待つ | 頼まれた設定を、AI が直に変えて結果を伝える |
| [#2186](https://github.com/devbasex/nd-factory/issues/2186) プロジェクトの追加 | 案のカードを順に確定する | チームを決めるカードを 1 回だけ残す（K6）。リポジトリ・シークレット・`.ndf/` は AI が直に進める |
| [#2187](https://github.com/devbasex/nd-factory/issues/2187) シークレットの入力のカード | 値を会話に書かせない | カードは、値を貼りやすくする手段として残す。会話で受け取った値も、AI が登録できる |
| [#2188](https://github.com/devbasex/nd-factory/issues/2188) 接続の確認 | ミッションに値が無いので、プロジェクトのセッションで打つ | アカウントのシークレットは、ミッションのセッションで確かめる。チームとプロジェクトのものは、今の設計のまま |
| [#2200](https://github.com/devbasex/nd-factory/issues/2200) | 上の 4 つと同じ前提 | 確定を待つ手順を、K6 と K7 だけに絞る |

オンボーディングの「作り始める」のカードは、要件を読んで直す場所として残す。確定を待つのは、プロジェクトを作る 1 回だけになる（K6）。1 回に 1 つ問う・掘り下げの数の上限は、シナリオを選んだときの進め方で、利用者はいつでも抜けられる。

## 承認に答えられないことの確かめ

守りの芯は 2 つである。**API は、人の要求と AI の要求を見分けて答えを受ける。NDF は、API が受けた答えの証拠があるときだけ、承認を受ける。**

| 道 | 今 | 塞ぎ方 | 落ちるべきテスト |
| --- | --- | --- | --- |
| API（`approvals.answer`） | 人のログインだけ。委任は 403 | ミッションの証明を `missionClosed` で断る | ミッションの証明で、リリース・設計・取り返しのつかない操作の 3 種を答える。403 でなければ落ちる。操作の表から `missionClosed` を外しても落ちる |
| 別の主体になる（ログインをつなぐ・サインインを作る） | 人に限る | K8 の 3 つを閉じる | ミッションの証明で 3 つを呼ぶ。403 でなければ落ちる |
| `ndf ask answer`・`--approve` | コンテナの中の AI が、直に打てる | [承認の証拠](#承認の証拠) と照合する | 証拠の無い承認・別の依頼の証拠・先頭のコミットが違う証拠で打つ。受ければ落ちる |
| 手元の Chrome で開いた nd-factory | 拡張機能がページごと止める | ページは開け、答えだけを断る（[下](#手元の-chrome-で開いた-nd-factory)） | 拡張機能の e2e で、つないだタブから承認のボタンを押す。答えが残れば落ちる |
| GitHub の Issue のチェック `- [x]` と `## 進行` の行 | NDF が、`decide: 設計の承認` のチェックを、だれが付けたかを見ずに承認と読む。開発のセッションの AI は今も付けられる | 証拠のあるチェックだけを承認と読む。人が GitHub で直に付けたチェックは、フロントの承認待ちに 1 回出して確かめる | AI が本人のログインでチェックを付ける。証拠が無いのに設計の承認が済めば落ちる |
| GitHub のコメント | 承認と読む所は、`ask`・`run`・`queue` を grep して 0 件だった | 今のまま。コメントから承認を読む変更を止めるテストを足す | 「承認する」とコメントする。承認が済めば落ちる |
| GitHub のレビューの承認と、人のマージ | プロジェクトの設定によっては、NDF が承認と読む | レビューとマージをしたのが本人の名前なら、証拠を求める。別の人の名前なら、そのまま読む | 本人のログインの AI がレビューを承認する。証拠が無いのに済めば落ちる |
| 別のセッションへの文 | 送り元の印が付き、答えにならない | 今のまま。ミッションの証明で送る文にも、同じ印を付けてある | ミッションの証明で `local_inputs.create` に問いの ID を付ける。受けるか、印の無い行が残れば落ちる |
| 別のセッションの端末に打つ | ミッションの証明では、開発のセッションのものを断る | つないだタブから開いたときも断る | ミッションの証明と、つないだタブから開く。403 でなければ落ちる |
| AI が立てたオーガナイザーとバトラー | 承認の 3 種は 403（`organizerMayAnswer`） | 今のまま | 今のテストが見る |

### 承認の証拠

1. 本人がフロントで答え、API が `approvals.answer` で受ける
2. nd ランタイムは、今と同じく答えを受け取り、コンテナの `/opt/nd-session/approvals/` に証拠を **root で** 書く。中の利用者は読むだけである
3. nd ランタイムが `ndf run --approve` か `ndf ask answer` を打つ
4. NDF が、証拠と照らしてから承認を受ける

| 決めること | 決めたこと |
| --- | --- |
| 証拠の中身 | 依頼の ID・承認の種類・Pull Request・先頭のコミット・答え・答えた時刻。理由の文と利用者の名前は書かない |
| 照合を求めるとき | 置き場の `mode` のファイルで決める。`all` は答え方の全部、`github` は Issue・レビュー・マージの読み方だけに照合を求める。ファイルが無い所（nd-factory の外）では、今のまま。nd ランタイムが root で書き、ミッションのセッションは `all`、開発のセッションは `github` にする |
| 開発のセッション | `--approve` の打ち方は変えない。Issue のチェックとレビューの読み方だけは、開発のセッションにも要る。ミッションの AI が付けたチェックを読むのは、開発のセッションの NDF だからである |
| 開発のセッションが証拠を読む所 | nd ランタイムが、そのプロジェクトの設計の承認の証拠を、同じ置き場に書く |
| 環境変数にしない理由 | AI が自分で打つ `ndf` の環境変数は、AI が外せる。root のファイルは外せない。NDF のファイルごと書き換える道は残る（R2） |

「開発のセッションの決まりは変えない」との関係: 開発のセッションで変わるのは、人が GitHub で直に付けたチェックの確かめが 1 回増えることだけである。これを足さないと、K1 を守れない。

### 手元の Chrome で開いた nd-factory

1. **印で断る。** 拡張機能が、操作しているタブの要求にヘッダー `nd-agent-connection` を足す（[試した形](local-browser.md#記録の残り方)）。API は、印のある要求を、ミッションの証明と同じに扱う。K1・K6・K7・K8 を断り、ほかは通す
2. **印の無い要求を、パスキーで断る（Q1）。** AI はページの中のスクリプトを動かせるので、token を取り出して、印を付けずに送れる

| 決めること | 決めたこと |
| --- | --- |
| だれに求めるか | ミッションのセッションに Chrome をつないだことのある人。利用者の行に、最初の接続で印を付け、外す操作は作らない |
| いつ登録するか | 最初の接続の前。接続を許す窓の前に 1 回登録し、無ければつながない。つないだ後に初めて登録できると、AI が自分の鍵を登録できる |
| 何に結ぶか | 承認の依頼の ID・先頭のコミット・答えの要約値。別の承認に使い回せない |
| 足す・消す | 今あるパスキーでの確かめが要る。ミッションの証明と印のある要求では、いつも断る |
| 端末をなくしたとき | 環境の運用者が、設置のコマンドで消す。フロントと API には、確かめを飛ばす道を置かない |
| 作り物の鍵 | Chrome の命令で仮の認証器を作れるが、登録した鍵の署名は作れない |
| テスト | 印を外した要求・ほかの承認の署名・使い済みの署名・つないだ後の初めての登録を送る。1 つでも通れば落ちる |

比べた案は次のとおりである。

| 案 | 採らない理由 |
| --- | --- |
| nd-factory のページを今のまま止める | オーナーの要望（どのサイトも操作できる）に反する。Cookie を渡せば、別の所から開ける |
| つないだサインインでの承認を断り、サインインし直してもらう | Google の Cookie を持つ AI は、新しいサインインを作れる |
| 印だけで断る | 手数は増えないが、R4 が残る。Q1 のほかの案として残した |

## 作りの Issue の分け方

| 順 | 作るもの | 行 | 待つもの | 終わったと分かること |
| --- | --- | --- | --- | --- |
| 1 | アカウントのシークレットをすべて渡し、動作中の登録と変更も届ける | 5 | 無し | 65 件と、後から足した 1 件が使える |
| 2 | Web を使えるようにする | 7 | 無し | 検索と閲覧の道具が一覧にある |
| 3 | MCP・コネクタ・claude.ai の道具を断たない | 6 | 無し（#2381 とは、先に終わった方に合わせる） | 管理の設定が無く、本人のコネクタが動く |
| 4 | 承認の証拠を nd ランタイムが置く | K1 | 無し | 証拠が root の持ち物で、中の利用者が書けない |
| 5 | NDF が証拠と照らす（ai-plugins の A） | 14 | 4 の証拠の形 | [確かめの表](#承認に答えられないことの確かめ) の NDF の行のテストが通る |
| 6 | GitHub・Codex・Kiro のログインを渡し、直に clone・push・マージする | 1・3・4・15・19 | 無し | 仲立ちを通さず、既定のブランチへも push できる |
| 7 | Docker・`ndf supervisor`・`ndf run`・キュー・待機などを開発のセッションと同じにする | 8・20〜24 | 6 | ミッションのセッションで `ndf run` が最後まで流れ、承認はフロントで待つ |
| 8 | 案内を書き直し、`private` でなくても止めない | 11・13・26 | 6 | 案内に「しない」が無い。公開に変えても会話が続く |
| 9 | 別のセッションと両方向にやり取りする | 12 | 無し | 開発のセッションからミッションへ送れる |
| 10 | ミッションの証明と、設定を直に変えること | 9・25・K6〜K8 | 9（文の出所を同じにするため） | 99 個の操作の表のとおりに通り、断られる |
| 11 | シナリオの手順を直す | 28 | 10 | 確定を待つのが K6 と K7 だけになる |
| 12 | 承認のパスキーと、つないだタブの印 | K1・Q1 | 10 | 手元の Chrome の行のテストが通る |
| 13 | 手元の Chrome の範囲・命令・Cookie・期限を外す | 10・27 | 12 | どのサイトも、Cookie も使える |
| 14 | NDF の hook と Skill の縛りを外す（ai-plugins の B） | 14 | 無し | ミッションのセッションで、下の表の hook が止めない |
| 15 | 使わなくなったコード・操作・行・テスト・文書を消す | 2・16〜18・30 | 6〜13 | `npm run knip` が通り、`consult-` の手順が 0 件になる |

- 早く効くものを先にした。1〜3 は互いを待たない。6（GitHub）は、承認の守り（4・5）を待たない。オーナーが、GitHub の印の確かめを取りやめると決めたためである。ミッションのセッションの AI も、開発のセッションの AI と同じく、Issue のチェックを本人の名前で付けられる
- 15 が終わるまで、前の版の nd ランタイムのための操作・カードと、書く前の差分の送りは残る
- 各 Issue は、自分の行の不変条件と「直すテスト」を同じ Pull Request で直す。守りを外すテストは消すだけにせず、できることを確かめるテストに替える
- 前の nd ランタイムには、これまでの形で始めさせる。新しい形は [使える機能](detail/runtime-update.md#使える機能の知らせ) に 1 つ足して見分ける

## ai-plugins で要る変更

| まとまり | 変更 | 当たる所（12.11.0） |
| --- | --- | --- |
| A 承認の証拠 | `ndf run --approve`・`ndf supervisor --approve`・`ndf ask answer` が、証拠の置き場があれば照合する。リリース・設計・取り返しのつかない操作の種類だけに掛ける | `domains/ask`・`domains/run`・`domains/queue` |
| A 承認の証拠 | Issue のチェック・`## 進行` の行・レビューの承認・人のマージを承認と読む所で、証拠を求める。無ければ、承認待ちとして出す | `criteria_marks.py`・`design_gate.py`・`start_conditions.py`・`run/on_github.py` |
| B hook | ミッションのセッションでは、下の hook を止める。`NDF_HOOK_OFF` に名前を並べれば今の版でも止まるので、nd-factory が先に渡す。名前の一覧を持たずに済むよう、「止めるものだけを外す」値を足す | `contracts/hooks/guards.json`・`hooks/tables.py` |
| B Skill | ミッションのセッションと分かる環境変数を見て、行いの縛りを読ませない。`chrome-cdp`（対象のオリジンの Cookie だけ・利用者のタブを触らない）、`theme`（1 回に 1 つ問う・推測を書かない）、`ndf-policies`（依頼が無ければしないこと）、`pr`（既定のブランチへ直にコミットしない・push の前の同意）、`official-skills-autoloader`（導入の前の同意）、`satellite`（頼まれた範囲だけ行う）、`issue-discovery`（明示の指示だけ）、`out-of-scope`・`worktree`・`backlog-refinement`・`requirements-design` の途中の確かめ。`release` は、本番の承認（K1）のほかの確かめだけ | 各 Skill の `SKILL.md` |
| B 残すもの | 承認ゲートの答えを人が行うことと、共通原則の C3〜C5。どちらも K1 と K7 に当たる | `contracts/data/ndf-common-principles.md` |

ミッションのセッションで止める hook は次の 11 個である。`context-limit`・`heredoc`・`rm-variable`・`env-dump`・`sleep`・`process-wait`・`human-action`・`ask-redirect`・`beginner-outbound`・`stop-wait`・`unattended`。

残りの 13 個は止めない。質問を中継へ渡す `ask-forward` のほか、知らせ・記録・受け渡しをするもので、Claude の操作を断たない。`ask-forward` は、質問をフロントへ書けなかったときだけ質問を断る。止めると、質問がフロントに出なくなる。`training` は、会話の学習の設定をオフに書き換える。Claude のできることは減らないが、本人の設定を変えるので、ここに挙げておく。

## MVV と指針に沿うか

| 項目 | 沿い方 |
| --- | --- |
| Mission | 会話で頼めばそのまま進み、案を読んで確定する手間が無くなる |
| Value 1 | 許可・確定・文の確かめの操作が無くなる。承認のパスキーだけが、Chrome をつないだ人に 1 操作増える |
| Value 4 | 人と同じ操作を、AI も API と MCP から行える。承認と P・C の確定は人だけに残す（K1・K6・K7） |
| Value 7 | 秘密の値を nd-factory のログ・操作の記録・リポジトリに書かない決まりは変えない。ndf-home に AI が値を書くことは、止めなくなる |
| Value 9・P2 | 見えるのは本人の権限の範囲だけ。広げる操作は本人が確定する |
| Value 10 | 設定の正本は今と同じサーバーの DB である |
| Value 13 | 開発のセッションと同じ作りに寄せ、専用のコードを消す |
| 指針（モーダルでの確認） | 確認のダイアログを足さない。`private` でないことは、1 行で知らせるだけにする |

## 確かめたことと、まだのこと

確かめたのは、このリポジトリのコードと NDF 12.11.0 のコードを読んだことだけで、動かして試してはいない。

| まだのこと | 外れたときの影響 | いつ確かめるか |
| --- | --- | --- |
| すべてのサイトを許した拡張機能が、Chrome のストアの審査を通るか | フォルダから読み込む形で配る | 順の 13 |
| `chrome.debugger` が、Cookie と Storage の命令をタブの接続で受けるか | Cookie は、拡張機能の `cookies` の権限で読む形にする | 順の 13 |
| つないだタブの、Service Worker からの要求にも印が付くか | 付かない要求はパスキーだけが止める | 順の 12 |
| 本人のコネクタが、コンテナの Claude Code で追加のサインインなしに動くか | 接続ごとに 1 回、本人のサインインが要る | 順の 3（#2381） |
| ミッションのコンテナのメモリが、Docker のサイドカーの分だけ増えて、同時に何本まで動くか | 使い始めるまでサイドカーを起こさない形にする | 順の 7 |
| NDF の Skill の `references/` にある縛り。`SKILL.md` だけを当たった | 残った縛りを、見つけたときに B へ足す | 順の 14 |
