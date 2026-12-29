# ミッションモードで外すものの一覧

[ミッションモードの制約を外す（設計）](mission-freedom.md) で外すもの・外し方・直すテストの一覧である。外さないものは [外さないもの](mission-freedom.md#外さないもの) にある。

1〜14 は Issue の表の行、15〜30 は数え直しで見つけた行である。数えたのは次の 3 つである。

- コード: `apps`・`packages` の `consultation` と `mission` の分岐（32 ファイル）と、`session.sh` の全部の手順
- 案内の文: `session.sh` の案内、ミッションシナリオの手順書、設計の文書
- NDF 12.11.0: hook の表（`guards.json`）の 24 個と、45 個の Skill の `SKILL.md`（縛りの語で絞り込んで読んだ。参照の文書 `references/` は数えていない）

「消す」は、どのセッションからも使われなくなるコードを指す。テストの場所は、`apps/nd-runtime/test`（nd）・`apps/api/test/modules`（api）・`apps/web/e2e` と `apps/web/test`（web）・`packages`（pkg）と略す。

**1・3・4・5・6・8・9・13・15・19〜24・26・28 の行はできた。** この 17 の行の「消すコード」と「今の場所」は、外す前の形を指す。このうち API の `missionPushWrites` だけは、前の版の nd ランタイムのために、最後の Issue まで残す。2 の行のうち、nd の `run/areas/github-requests.ts` とテスト `github-requests-run` も、仲立ちと一緒に消した。

## Issue の表の行

| # | 外すもの | 外し方 | 変えるファイル | 消すコード | 直すテスト |
| --- | --- | --- | --- | --- | --- |
| 1 | GitHub のログインと仲立ち（I44・I45） | 開発のセッションと同じ認証の置き場をマウントする。`git` と `gh` の差し替えをやめる | `session-containers.ts`（`CONSULTATION_AUTH`・`createContainer`）・`session.sh`（`start`） | `github-gate.ts`・`github-links.ts`・`github-rules.ts`、`session.sh` の `github_gate_setup` と `github-links` | nd: `session-containers`（ログインが見えることへ逆にする）。`github-gate`・`github-gate.integration`・`github-rules` は消す |
| 2 | 書き込み先の許可・公開の宛先の確定（I39・I47） | 直に書けるので要らない | `local-session-chat.tsx`・`operations/index` | API と契約の `github-requests.ts`、nd の `run/areas/github-requests.ts`、フロントの `github-requests.tsx`、`machine` の経路の対応する操作 | nd: `github-requests-run`、api: `github-requests`、web: `github-requests` は消す |
| 3 | 既定のブランチへの push・ndf-home の外のマージ・ブランチの削除・タグの拒否 | 1 と一緒に無くなる。GitHub の保護だけが止める | 1 と同じ | 1 と同じ | nd: `github-rules` は消す。`mission-git` に、既定のブランチへ push できるテストを足す |
| 4 | Codex・Kiro のログイン | 1 と同じマウントで渡る | `session-containers.ts` | `CONSULTATION_AUTH` | nd: `session-containers` |
| 5 | シークレット | [アカウントのシークレットをすべて渡す](mission-freedom.md#アカウントのシークレットをすべて渡す) | `session-secrets.ts`・`containers.ts`・`secrets/delivery.ts`・nd の `session-containers.ts`（`SECRETS_TMPFS`）・フロントの `session-secrets.tsx`・`session-control.tsx` | `takesLiveSecrets` の相談の条件、`resumable` の相談の断り | api: `session-secrets`・`mission-sessions`（渡さないテストを逆にする）、nd: `session-containers`、web: `session-control`・`mission-session` |
| 6 | MCP・コネクタ・claude.ai の道具・Design・外で動くエージェント | 管理の設定ファイルを置かず、前に置いたものは再開のときに消す。[#2381](https://github.com/devbasex/nd-factory/issues/2381) のコネクタの選択は、ミッションでは「すべて」にする | nd の `session-containers.ts`・`session.sh` | `consult-settings` | nd: `session-containers`・`run`（管理の設定が無いことへ逆にする） |
| 7 | Web の検索と閲覧 | 6 と同じ。`web` の値は受けても使わない | フロントの `mission-start.tsx`・`theme-list.tsx`・`theme.tsx`、`containers.ts` | 契約と行の `consultation.web`（前の行は読める形に残す） | web: `mission-session`・`mission-pages`、api: `mission-sessions` |
| 8 | Docker のサイドカー・`ndf supervisor`・`ndf run`・Issue の作成 | 開発のセッションと同じ始め方を通す。`NDF_ASK_SCREEN=1` も渡し、中の `ndf` の承認を nd-factory のフロントで受ける | nd の `session-containers.ts`（`startConsultation`）・`session.sh`（`start`）・`session-project.ts` | `startConsultation` の専用の分岐 | nd: `session-containers`・`run`・`sessions` |
| 9 | 設定の変更の確定（I47） | [ミッションの証明](mission-freedom.md#ミッションの証明) で、AI が API を直に呼ぶ（MCP は [端点ができてから](detail/mission-tokens.md#置き場)）。設定の案は K6 と K7 と、値を本人が入れるシークレットの入力だけに残した（後から、[シークレットのアカウントグループを移す案](work-teams.md#今の-2-つの決まりとの両立) を足した）。前に書いた行は読める形に残す | `operation.ts`・`authorize.ts`・`setting-plans.ts`・`operations/setting-proposals.ts`・フロントの設定の案のカード | 設定の案の、K6・K7 のほかの種類と、確定なしの変更と「元に戻す」（`setting_plans.revert`） | pkg: `core/authorize`・`operations`、api: `setting-plans`・`setting-plans-create`、nd: `setting-plans`・`setting-plans-run`、web: `setting-plans` |
| 10 | 手元の Chrome のサイトの許可・nd-factory と GitHub のページ・Cookie・送信などの案内 | [手元の Chrome](mission-freedom.md#手元の-chrome-で外すこと) に書く | 拡張機能の `guard.ts` と窓・`nd-browser.ts`・`browser-connections.ts`・`session.sh`（`browser_guide`） | 外した。どのセッションの接続でも、足した nd-factory のページを開ける | 拡張機能: `guard.spec`・`mark.spec`（どのセッションの接続でも通る）、api: `browser-connections`、web: `browser-connection` |
| 11 | ndf-home が `private` でないと止める（I38） | 開始・再開・文の送信・push を止めない。会話の見出しに 1 行だけ知らせる | `containers.ts`・`consultations.ts`・`inputs.ts`・`session-messages.ts`・nd の `prepareAccess` | `repository_not_private` を返す所のうち、登録と設定の控えのほか。`must_be_private` | api: `consultations`・`mission-sessions`・`session-messages`（止まることから、続くことへ逆にする） |
| 12 | 別のセッションとのやり取り（I48） | 本人のどのセッションとも、ミッションのセッションから両方向に送れる。開発のセッションどうしは、今のまま送れない。送る条件の案内を消す。送り元の印は残す（K8） | `session-messages.ts`（API・nd）・`session-containers/deliveries.ts`（`sessionNumberLists`）・`session.sh` | `not_mission`・`text_blocked`・`repository_not_private` の断り | api と nd: `session-messages`、web: `session-messages`・`session-message-send` |
| 13 | `consult_guide` の行いの縛り | できた。ミッションの文を [新しい案内](mission-freedom.md#新しい案内) の事実だけに書き直し、`onboarding_guide` は進め方とコマンドの説明だけにした。テーマの相談の文は、30 の行と一緒に消す | `session.sh` | `consult_guide` のミッションの文の縛り、`onboarding_guide` の縛り | nd: `mission-git`（案内のテスト）・`onboarding-command`・`session-containers` |
| 14 | NDF の hook と Skill の縛り | [ai-plugins で要る変更](mission-freedom.md#ai-plugins-で要る変更) と、`NDF_HOOK_OFF` で止める | `session.sh`（`start`） | 無し | nd: `run`（渡す環境変数） |

## 数え直しで見つけた行

| # | 外すもの | 今の場所 | 外し方と直すテスト |
| --- | --- | --- | --- |
| 15 | 取得と push を別のコンテナが行い、AI は commit しかできない | `session.sh` の `consult-fetch`・`consult-import`・`consult-export`・`consult-push`・`mission-push`・`consult-pushed`、nd の `refreshUpstream`・`push`、API の `missionPushWrites` | `clone` と AI の push に替えて消す。nd: `consultation-git` は書く前の差分のテストだけを残し、`mission-git` は直の push のテストへ書き直す |
| 16 | 書く前の差分と、人が読んだコミットだけを書く決まり | `consultation-diffs.ts`（API・nd）・`consult-diff`・`consultations.push` | 消す。api: `consultations`、nd: `consultation-diffs`。差分は、開発のセッションと同じ差分の欄で読める |
| 17 | 人が読んだ文だけを Issue にする「既存のプロジェクトへ伝える」 | `handovers.ts`・`handover-check.ts`・`consult-issue`・`consultations.hand` | 消す。AI が `gh` で直に作る。api: `handovers`、nd: `consultation-issue`、pkg: `core/handover-check` は消す |
| 18 | 選んだプロジェクトの写しだけを読む | `consultation-materials.ts`・`consult-material`・`consult-materials`・`consult-notes` | 消す。どのリポジトリも直に読める。nd: `consultation-materials` は消す |
| 19 | 1 回に 1 つ問う・ブランチを移らない・ぶつかりは必ず聞く・頼まれたことだけ書く・断られたら別の方法を試さない | `consult_guide` | 13 と一緒に消す |
| 20 | 手元の Chrome の案内を渡さない | `session_guide` | 渡した。使い方だけの [同じ案内](detail/nd-browser.md#ai-への案内) を、開発のセッションにも渡す。nd: `mission-git`・`session-containers` |
| 21 | 共有文書・承認の行・担当者・再開・Dockerfile・プロジェクトのイメージの案内を渡さない | `session_guide` | 開発のセッションと同じ道具の説明を渡す。nd: `session-containers` |
| 22 | バトラー・計画・キュー・中断した実行の続き・待機モード・止まった後の自動の再開を使わない | `session.sh` の `start`、API の `continueRun`・`orderQueue`、nd の `schedule.ts` と `polls.ts` | 相談の分岐を外す。api: `containers`・`local`、nd: `session-standby-script`・`schedule` |
| 23 | 引継ぎの写しを受けない | `session-handoffs.ts`（API・nd） | 分岐を外す。中身は本人だけに見せる（I36）。api と nd: `session-handoffs` |
| 24 | NDF の設定の取り込み（`ndf_setting_pulls`）を断る・設定の一覧から外す | `ndf-setting-pulls.ts`・`ndf-settings-view.ts` | 分岐を外す。api: `ndf-setting-pulls`、web: `ndf-settings-view` |
| 25 | PC から転送の案に書けるプロジェクトを、選んだ材料と ndf-home に絞る | `secret-scans.ts` の `allowedProjects` | できた。ミッションのセッションでは、本人が書けるすべてにし、確定を待たずに [その場で送る](secret-transfer.md#確定を待たずに送る)。ミッションでないセッションの案では、絞ったままにする。api: `secret-transfers`・`setting-plans-create` |
| 26 | 会話・ファイル・コミットに秘密の値を書かない案内と、秘密の形を見つけて断る検査 | `consult_guide`・`session-project.ts`・`onboarding-command.ts`・`setting-plans.ts` の `hasSecretShape`・`session-messages.ts` の `isBlockedText` | できた。ミッションでは案内も断りも外した。設定の案は、nd ランタイムも API も秘密の形で断らない。シークレットの用途（`description`）だけは、どのセッションにも掛かる [登録の決まり](detail/secrets.md#登録する操作) で断る。ログと操作の記録に値を書かない決まりと、設定の控えの取り込みと書き出しで秘密の形を除く検査は、nd-factory の側の守りなので変えない。nd: `onboarding-command`・`setting-plans`・`setting-plans-run`・`hook`、api: `setting-plans-create`・`setting-plans-secret-entry` |
| 27 | 手元の Chrome の接続を、操作の無い 15 分と、つないでから 8 時間で切る | `browser-connections.ts` | 外した。どのセッションの接続も、[動いている間は時間で切らない](detail/browser-connections.md#期限と切れた理由)。中継の 1 本の長さの上限では、自動でつなぎ直す。api: `browser-connections`、web: `browser-connection` |
| 28 | ミッションシナリオとオンボーディングの「守ること」と、確定を待つ手順 | `packages/contracts/data/mission-scenarios/skills/*/SKILL.md`・`onboarding_guide`・シナリオの定義 | できた。[シナリオへの当たり](mission-freedom.md#ミッションシナリオへの当たり) に書いた。`onboarding_guide` の秘密の形の案内は、断る検査と一緒に外した（26 の行）。pkg: `contracts/mission-scenarios`、nd: `mission-scenarios.integration` |
| 29 | Google の中継を、相談のセッションでは使わない（設計だけで、まだ無い） | [Google アカウント](google-account.md) | 作るときに、アカウントの連携ならミッションでも使えるようにする |
| 30 | テーマの相談（`theme_id` を付ける形）と、相談だけの使える機能・断る理由 | `consultations.create`・`runtime_outdated` の相談の分岐 | フロントから始める所はもう無い。最後の Issue で消す。api: `consultations`・`containers` |

不変条件は、[設計書の表](design.md#不変条件) に、消す・直す先を書いた。

| 不変条件 | これから |
| --- | --- |
| I38 | 登録と設定の控えだけに絞る（K10） |
| I39・I44・I45 | 消す。ミッションのセッションだけに掛かる決まりで、開発のセッションには今も無い |
| I46 | 変えない（K2） |
| I47 | 「割り当てと見られる範囲を変える操作と、消すと戻せない操作の確定は、フロントの本人の操作だけで起きる」に直した（K6・K7）。2 の行の許可と公開の宛先は、前の版の nd ランタイムのために、表にまだ残す |
| I48 | 「別のセッションから入る文は、送り元か送り先がミッションのセッションである、同じ持ち主の動いているセッションの間だけで届き、答え・命令・承認にならない」に直す |
| I49（足した） | 「nd-factory の API とミッションのセッションの `ndf` は、AI からの開発の承認の答えを受けない」。API は守っている。`ndf` は、順 5 で証拠と照らすようになると守る |
