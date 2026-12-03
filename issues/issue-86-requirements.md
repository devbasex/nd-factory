# GitHub のサインインを Cognito へ渡す受け持ちを決め、GitHub の利用者がサインインとログインのつなぎを使えるようにする

元の Issue: https://github.com/devbasex/nd-factory/issues/86

## 何が起きたか

2026-11-21、人の認証の課題（ https://github.com/devbasex/nd-factory/issues/2 ）の設計の Pull Request（ https://github.com/devbasex/nd-factory/pull/84 ）を AI がレビュー（cross-review）したとき、ログインをつなぐ照合（`verifyLoginToLink`）の行について、GitHub を Cognito の IdP として直に受けられるかが決まっていないと指摘された（指摘 r1-9）。全体の設計は、Cognito の利用者プールが Google と GitHub を IdP として受けることを前提にしていたが、この前提は試しておらず、プラットフォームの設計の「未確認のまま残ること」に残っていた。同じレビューの別の指摘（r1-7）を受けて、修正担当の AI は、GitHub のサインインとログインのつなぎを仲介の IdP を登録した設置でだけ出し、#4 は Google だけで受け入れるように設計を直した。これは全体の要求 F1（Google か GitHub でサインインできる）の範囲を変える要求の変更なので、#84 ではその直しを戻し、GitHub をどう受けるかを決める課題としてこの課題が起票された。

その後 2026-12-01、利用者とチームの課題（ https://github.com/devbasex/nd-factory/issues/4 ）の設計で、GitHub の文書と実際の応答を調べた。GitHub は利用者向けの OAuth の流れで ID token を出さず、OIDC の発見の文書もメールアドレスの属性と userInfo の端点を持たなかった。そのため #4 は Google だけをスタックに入れ、GitHub の部分の受け入れ条件（2・52・55）を、この課題の結論が出るまで残した（ #4 の設計の決定 7。 https://github.com/devbasex/nd-factory/pull/320 ）。

## 種類

機能追加（GitHub と Cognito の間で ID token を出す仲介は、これまでの全体の設計に無い約束で、それを足すため。仲介を置かずに GitHub を外すと決めた場合も、全体の要求 F1 の約束を変える変更になる。課題のラベルは `enhancement`）

## 今の姿

これまで、全体の要求と設計は GitHub でのサインインを約束していたが、GitHub のサインインを Cognito へ渡す部品は決まっておらず、スタックも Google だけを受けていた。

| 観点 | 今の姿 | 根拠 |
| --- | --- | --- |
| 全体の要求 | 段 1 の受け入れで、Google か GitHub でサインインし、2 つのログインを同じ利用者へつなげることを求めている（F1・S8-1） | [全体の要求仕様書](../docs/requirements.md) |
| Cognito の設計 | 利用者プールは「Google（と GitHub）の IdP からだけ入る」と書かれている。ログインをつなぐ流れの `prompt` は、Google が `select_account`、GitHub が `login` と決めてある | [プラットフォームの設計の資源ごとの形](../docs/design/platform.md#資源ごとの形)・[詳細設計の `verifyLoginToLink`](../docs/design/detail.md#認証) |
| 未確認の記録 | 「未確認のまま残ること」の「GitHub の IdP」の行と、外部の調査の「確認できなかったこと」の行が、どちらも「試していない」のまま残っている。全体の設計の未決の表にも「GitHub のサインインの仲介（#86）」の行がある | [プラットフォームの設計](../docs/design/platform.md)・[全体の設計](../docs/design/overview.md) |
| GitHub の事実 | GitHub は OAuth の流れで OpenID Connect を実装しておらず、ID token を出さない。GitHub の OIDC の発見の文書の `claims_supported` は `email` を含まず、`userinfo_endpoint` も無い（2026-12-01 に #4 の設計が取得した） | https://docs.github.com/en/apps/github-authentication-discovery-endpoints ・ https://github.com/login/oauth/.well-known/openid-configuration |
| Cognito が OIDC の IdP に求めること | 署名つきの ID token を出し、`jwks_uri` で鍵を公開し、HTTPS の端点を持つ。利用者プールは認可コードを token に換え、userInfo を呼んで属性を利用者プールへ対応づける | https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-oidc-idp.html ・ https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-oidc-flow.html |
| 主体の引き元 | API は初めてのサインインで利用者プールの利用者を読み（`AdminGetUser`）、属性 `identities` から IdP の名前と IdP の利用者の ID を得て、ログインの行の `idp`・`subject` にする。IdP の名前は設定で `google` か `github` に当てる | [データの設計の Cognito の主体の対応の行](../docs/design/data.md#cognito-の主体の対応の行) |
| アカウントの選び直し | IdP ごとにログインのつなぎを有効にする条件として、2 つのアカウントでサインインしたブラウザーから、今の結び付きと別のアカウントを選び直せることを、設置した環境で確認すると決めてある | [詳細設計の `verifyLoginToLink`](../docs/design/detail.md#認証) |
| スタック | 利用者プールに合成する IdP は Google だけで、画面のアプリのクライアントが許す IdP も Google だけである。テスト（`infra/test/app-stack-login.test.ts`）がこの形を固定している | `infra/lib/app-stack.ts`。`npx vitest run infra/test/app-stack-login.test.ts packages/core/test/auth.test.ts` → 2 ファイル 69 件が通る（2026-12-03） |
| 画面 | サインインの画面のコードに GitHub の選択肢は無い。自分の設定の画面（`apps/web/src/screens/me.tsx`）は、つなぐ候補に Google と GitHub の両方を並べている。GitHub を選んだときの結果は未確認 | `apps/web/src` を `github` で検索した結果（2026-12-03） |

## 何を足すか・変えるか

| 変わる点 | 今 | この課題の後 |
| --- | --- | --- |
| GitHub のサインインを Cognito へ渡す受け持ち | 決まっていない | 全体の設計に、仲介を置くか GitHub を外すか、置くならどの部品で受け持つかが書かれる |
| 主体の対応づけ方 | 決まっていない | GitHub の数値の利用者 ID を主体にし、変えられる login（ユーザー名）は主体に使わないことが書かれる |
| 属性の対応づけ方 | 決まっていない | メールアドレスと、それが検証済みかの値の出所が書かれる |
| 署名の鍵 | 無い | 仲介を置く場合、ID token の署名の鍵の保存先と差し替えの手順が書かれる |
| アカウントの選び直し | GitHub で成り立つか未確認 | ログインをつなぐ流れで、別の GitHub のアカウントを選び直せることが実装の条件として書かれ、検証環境で確認される |
| 未確認の記録 | 「試していない」 | 確認した結果と出所の URL に置き換わる |
| スタックと画面 | Google だけを受ける | 仲介を置く場合、GitHub の IdP が合成され、サインインの画面とつなぐ候補に GitHub が出る（画面に出すのは #4。対象範囲の変更を参照）。外す場合、GitHub は画面と全体の要求から外れる |

## 今の利用者への影響と互換

- Google でサインインしている利用者の使い方は変わらない
- 自分で設置する人は、仲介を置く場合、GitHub の OAuth App の登録と、client secret・署名の鍵の用意が設置の手順に加わる。GitHub を使わない設置は、今と同じく Google だけで設置できる

## なぜ困るか

- GitHub でサインインしたい利用者は、nd-factory に入れない
- Google のログインを 1 つだけ結んだ利用者は、GitHub を結べないため、2 つ目のログインを足せない（#4 の設計の決定 7 の代償）
- #4 の受け入れ条件 2・52・55 の GitHub の部分を満たせず、#4 を閉じられない。段 1 の受け入れ（S8-1）も満たせない
- 自分の設定の画面は、受け手の無い GitHub をつなぐ候補に出している

## 目的

- 目的は、GitHub のサインインを Cognito へ渡す受け持ちを全体の設計で決め、決めた形で GitHub の利用者がサインインとログインのつなぎを使えるようにすることである
- あわせて、仲介を置く場合に、誰がサインインできるかを決める部品と、その部品が持つ秘密（GitHub の client secret と署名の鍵）の扱いを、設計と検査で守れるようにすることである

## 対象範囲

含む:

- 仲介する OIDC の IdP の形の比較と決定。候補は、自前の小さな OIDC の端点を API の側に置く・既存の部品を使う・GitHub を外す、の 3 つ
- 仲介が出す ID token の主体（GitHub の数値の利用者 ID を `sub` にする）と、属性（メールアドレスと検証済みの値）の対応づけ方
- 署名の鍵の保存先と差し替えの手順
- アカウントを選び直す動作（ログインをつなぐ流れの `prompt=login` と、`already_linked` の後の選び直しで、GitHub の側の既存のサインインを使わずに別のアカウントを選べるか）を、実装の条件として設計に書くこと
- 利用者プールの属性 `identities` から引く `idp`・`subject` が、仲介を通しても同じ形で取れることの確認
- 決めた形を API とインフラに作り、スタックの合成~~と画面~~に GitHub を出すこと（前提 1）。画面に GitHub を出すことは、利用者とチームの課題（ https://github.com/devbasex/nd-factory/issues/4 ）が行う形へ変更（2026-12-03、設計の案。このプロジェクトの持ち主が設計承認ゲートで承認する）。受け入れ条件 10・13 は、#4 の実装を反映した後に確認する

含まない:

- Google の IdP（Cognito が直に受ける。今の形のまま）
- ログインをつなぐ流れと、外したログインの失効の手順そのもの（#84 で決めた）
- #4 の受け入れ条件 2・52・55 を閉じること（#4 が行う。この課題はそれを満たせる状態にする）
- GitHub App（リポジトリの操作に使う App）の導入と token（ https://github.com/devbasex/nd-factory/issues/259 ・ https://github.com/devbasex/nd-factory/issues/33 ）
- 秘密を回す周期と手順の全体（ https://github.com/devbasex/nd-factory/issues/132 ）。この課題は仲介の署名の鍵の差し替えだけを扱う

## 前提

- 前提 1: この課題は、受け持ちを決めて全体の設計に書くことに加えて、決めた形を API とインフラに作るところまでを含む。開発計画の作業 `github-idp` の触る場所が api・infra のためである。設計承認ゲートでこのプロジェクトの持ち主が設計だけに絞ると決めたら、受け入れ条件 10〜19 を別の課題へ移す
- 前提 2: 仲介の形は設計で比べて決め、このプロジェクトの持ち主が設計承認ゲートで承認する。仲介は GitHub の client secret と署名の鍵を持ち、誰がサインインできるかを決める認証の部品なので、共通原則の C1（秘密に触れる）と C2（認証を変える）に当たる。この要求は形を 1 つに固定しない
- 前提 3: 受け入れ条件 10〜19 は仲介を置く案に決まったときに、20〜21 は GitHub を外す案に決まったときに使う。1〜9 と 22 はどちらの案でも使う
- 前提 4: CI は AWS の資格情報を持たない。Cognito・GitHub との往復は、検証環境へ反映した後に手で確認する

## 受け入れ条件

どちらの案でも満たす（設計の記述）:

- [ ] 1. 全体の設計（`docs/design/platform.md`・`docs/design/data.md`・`docs/design/detail.md`）に、GitHub のサインインを Cognito へ渡す受け持ち（仲介を置くか外すか、置くならどの部品か）が書かれている。仲介が新しい HTTP の端点を持つときは、API の設計（`docs/design/api.md`）にもその端点が書かれている
- [ ] 2. 全体の設計に、主体の対応づけ方が書かれている。GitHub の数値の利用者 ID を仲介の ID token の `sub` にし、利用者プールの `identities` の利用者の ID にする。GitHub の login は主体に使わない
- [ ] 3. 全体の設計に、Cognito へ渡すメールアドレスと、それが検証済みかの値の出所が書かれている。GitHub が検証済みとしないアドレスを、検証済みとして渡さないことが書かれている
- [ ] 4. 全体の設計に、署名の鍵の保存先（リポジトリと合成の出力の外）と差し替えの手順、差し替えの間もサインインが通り続ける条件が書かれている
- [ ] 5. 全体の設計に、アカウントを選び直す動作が GitHub のログインのつなぎを有効にする条件として書かれている。ログインをつなぐ流れの `prompt=login` と `already_linked` の後の選び直しで、GitHub の側の既存のサインインを使わずに別のアカウントを選べることが、その条件に含まれている
- [ ] 6. プラットフォームの設計の「未確認のまま残ること」の「GitHub の IdP」の行と、外部の調査の「確認できなかったこと」の GitHub の行が、確認した結果と出所の URL で置き換わっている
- [ ] 7. 決定の記録に、選んだ案と、採らなかった案（自前の端点・既存の部品・GitHub を外す、のうち選ばなかったもの）とその理由が書かれている
- [ ] 8. 決定の記録に、選んだ案で増える運用の費用の見込みと依存するサービスが書かれている（MVV の Value 6）
- [ ] 9. 全体の設計の未決の表の「GitHub のサインインの仲介」の行が、決定へのリンクに置き換わるか、消えている

仲介を置く案に決まったとき（作るもの）:

- [ ] 10. 検証環境で、サインインの画面から GitHub を選んでサインインすると、Google と同じくサインインが確定する（`sessions.create` が成功し、自分の設定の画面に GitHub のログインが 1 件載る）
- [ ] 11. 10 で作られた利用者プールの利用者の属性 `identities` は、IdP の名前が `github` に当たり、利用者の ID が GitHub の数値の利用者 ID になる
- [ ] 12. GitHub の login を変えた後に同じ GitHub のアカウントでサインインすると、同じ nd-factory の利用者として入り、新しい利用者は作られない
- [ ] 13. 前提: Cognito のブラウザーセッションがあり、GitHub で 2 つのアカウントにサインインしたブラウザーがある
      操作: 自分の設定の画面から GitHub のログインをつなぐ流れを始め、今の結び付きと別のアカウントを選ぶ
      結果: GitHub の認証し直しかアカウントの選びの画面が出て、選んだアカウントがつながる。`already_linked` の後の選び直しでも同じく別のアカウントを選べる
- [ ] 14. 仲介の認可の端点は、登録した利用者プールの戻り先と違う `redirect_uri` の要求に、認可コードを返さないことを単体テストが示す
- [ ] 15. 仲介の token の端点は、クライアントの認証が合わない要求・使った認可コードの 2 回目の交換・期限を過ぎた認可コードに ID token を出さないことを、単体テストがそれぞれ示す
- [ ] 16. 署名の鍵を手順書の手順で差し替えた後も、検証環境で GitHub のサインインが通る
- [ ] 17. GitHub の client secret と署名の秘密鍵が、リポジトリ・合成したテンプレート・CI の記録・ログに出ない。合成のテストが、スタックはこれらをシークレットの動的な参照で読むことを示し、漏れの検査が通る
- [ ] 18. GitHub の設定を入れない設置では、今と同じく Google だけを合成し、Google でサインインできる（退行しない）
      前提の確認: `npx vitest run infra/test/app-stack-login.test.ts` → 通る（2026-12-03。Google の IdP だけを持つログインの資源の形を固定している）
- [ ] 19. Google のサインインと、Google のログインのつなぎ・外しは、今と同じく通る（退行しない）
      前提の確認: `npx vitest run packages/core/test/auth.test.ts` → 通る（2026-12-03）

GitHub を外す案に決まったとき:

- [ ] 20. 全体の要求仕様書（`docs/requirements.md`）の F1・S8-1 と、全体の設計から GitHub のサインインが外れ、~~利用者~~このプロジェクトの持ち主が外すと決めた日付と理由が全体の要求仕様書に残っている（2026-12-03、決める人の呼び方を明確にした。条件の中身は変えない）
- [ ] 21. サインインの画面と自分の設定の画面が、GitHub を選択肢にもつなぐ候補にも出さない

どちらの案でも満たす（検査）:

- [ ] 22. `npm run check` と `npm run e2e` が通る

## 非機能の条件

| 大項目 | 条件 |
| --- | --- |
| 可用性 | 仲介を置く場合、仲介が応答しないときも Google のサインインとサインイン済みの利用者の操作は止まらない（設計に書く） |
| 運用・保守性 | 仲介を置く場合、署名の鍵の差し替えは手順書の手順で行え、反映のパイプラインか設置のコマンドの外で AWS の資源を変えない（MVV の P1） |
| セキュリティ | 仲介を置く場合、受け入れ条件 3・14・15・17 を満たす。仲介のログに GitHub の token・認可コード・ID token・client secret を書かない |

## 影響

| 対象 | 影響 |
| --- | --- |
| 公開インタフェース | 仲介を置く案: 新しい公開の HTTP の端点（OIDC の発見・認可・token・鍵の公開・userInfo のうち設計が決めたもの）が加わる。既存の操作の形（`packages/contracts`）は変わらない。GitHub を外す案: `packages/contracts` の操作と行の定義の `idp` の値から `github` が外れる（互換なし） |
| データ | 仲介を置く案: 署名の鍵の保存が加わる。認可コードを 1 回だけ使わせるための保存が要るかは設計で決める。ログインの行（`idp`・`subject`）の形は変えない |
| 既存の振る舞い | Google のサインインとログインのつなぎは変わらない。仲介を置く案では、GitHub の設定を入れた設置でだけ、サインインの画面とつなぐ候補に GitHub が出る |

## ドメインイベント

仲介を置く案での、GitHub でのサインインの流れである。

| # | イベント | 引き金 | 失敗したとき | 順序の前提 |
| --- | --- | --- | --- | --- |
| E1 | 利用者がサインインの画面で GitHub を選んだ | 利用者の操作 | — | GitHub の設定を入れた設置である |
| E2 | Cognito が利用者を仲介の認可の端点へ送った | E1 | 戻り先が登録と違えば、仲介は認可コードを返さない（受け入れ条件 14） | E1 |
| E3 | 利用者が GitHub でアカウントを選び、認可した | E2 | 利用者が拒んだら、仲介は Cognito へ誤りを返し、サインインは確定しない | E2。ログインをつなぐ流れでは選び直しの画面が出る（受け入れ条件 13） |
| E4 | 仲介が GitHub の認可コードを GitHub の token に換え、GitHub の利用者（数値の ID・検証済みのメールアドレス）を読んだ | E3 | GitHub が応答しなければ、Cognito へ誤りを返す。Google のサインインは影響を受けない（非機能の可用性） | E3 |
| E5 | 仲介が自分の認可コードを Cognito の戻り先へ返した | E4 | — | E4 |
| E6 | Cognito が仲介の token の端点で認可コードを ID token に換え、公開した鍵で署名を検証した | E5 | 認証が合わない・2 回目・期限切れなら ID token を出さない（受け入れ条件 15）。署名が合わなければ、サインインは確定しない | E5。鍵の差し替えの間は、新旧の鍵が公開されている（受け入れ条件 4・16） |
| E7 | Cognito が利用者プールの利用者を作るか更新し、`identities` に `github` と数値の ID を書いた | E6 | — | E6 |
| E8 | 画面が `sessions.create`（つなぐ流れでは `logins.create`）を呼び、API が `identities` から `idp`・`subject` を引いた | E7 | 引けなければ今の設計どおり `unauthorized` | E7（受け入れ条件 10〜12） |
| E9 | 運用者が署名の鍵を差し替えた | 手順書の手順 | 差し替えの途中で止まったら、旧い鍵で署名を続ける | — |

## 検証手段

| 項目 | 手段 |
| --- | --- |
| テスト | `npm run check`（単体テストと合成のテストを含む）・`npm run e2e` |
| 静的解析・型検査 | `npm run check`（lint・型検査・生成物の差） |
| 手動確認（マージ前） | 受け入れ条件 1〜9 は設計書の記述なので、設計の Pull Request の差分で該当の節を読んで判定する |
| 手動確認 | 受け入れ条件 10〜13・16 は、検証環境へ反映した後に、実際の GitHub のアカウント（2 つ）で手で行う |

## リリース後の確認の計画

| 条件 | 経路を動かすバージョン | 確かめる時点 |
| --- | --- | --- |
| 10. GitHub でサインインが確定する | 配ったバージョン | このリリースの後 |
| 11. `identities` の利用者の ID が GitHub の数値の ID になる | 配ったバージョン | このリリースの後 |
| 12. login を変えても同じ利用者として入る | 配ったバージョン | このリリースの後 |
| 13. ログインをつなぐ流れで別のアカウントを選び直せる | 配ったバージョン | このリリースの後 |
| 16. 署名の鍵の差し替えの後もサインインが通る | 配ったバージョン | このリリースの後 |

## 前提とする取り決め

| 項目 | 参照先 / 決めたこと |
| --- | --- |
| プロジェクト構造 | [AGENTS.md](../AGENTS.md) の「リポジトリの形」と、[プラットフォームの設計の言語と書き方の決まり](../docs/design/platform.md#言語と書き方の決まり) |
| 秘密と値 | [AGENTS.md](../AGENTS.md) の「秘密とインフラの値を置かない」。秘密は Secrets Manager に置き、スタックは動的な参照で読む。例とテストは作り物の値だけを使う |
| テスト戦略 | 仲介の端点の拒む条件は単体テストで、スタックの形は合成のテストで示す。Cognito・GitHub との往復は検証環境で手で確認する（前提 4） |

## 境界

| 区分 | 内容 |
| --- | --- |
| 常に行う | `npm run check` を通す。秘密を Secrets Manager に置き、例とテストに作り物の値を使う |
| 確認してから行う | 仲介の形の選択と、認証の部品を足すこと（設計承認ゲート。C1・C2）。全体の要求 F1 を変えること（外す案） |
| 行わない | GitHub の client secret と署名の鍵をリポジトリ・合成の出力・ログに置く。設置のコマンドの外で `cdk deploy` を打つ。ログインをつなぐ流れと失効の手順そのものを変える |

## 未決

| 項目 | 誰が決めるか | 期限 |
| --- | --- | --- |
| 仲介の形（自前の端点・既存の部品・GitHub を外す） | このプロジェクトの持ち主 | 設計承認ゲート |
| 仲介が決まるまで GitHub の選択肢をどう扱うか（#4 の受け入れを Google だけで閉じるか、この課題を #4 の前に置くか） | このプロジェクトの持ち主 | 設計承認ゲート |
| この課題で実装まで行うか、設計だけに絞るか（前提 1） | このプロジェクトの持ち主 | 設計承認ゲート |

## 起票者の推定

| # | 条件 | 推した出所 | この要求での扱い |
| --- | --- | --- | --- |
| S1 | 仲介の候補として「自前の OIDC の端点・既存の部品・GitHub を外す」の 3 つを挙げる | 課題の本文の「起票者の推定」（PR #84 の cross-review の指摘 r1-9 と、プラットフォームの設計の、未確認として残した GitHub の IdP の行） | 対象範囲と受け入れ条件 7。どれを選ぶかは未決の表でこのプロジェクトの持ち主が決める |
| S2 | 主体を GitHub の数値の利用者 ID にする | 課題の本文の「起票者の推定」（GitHub の login は変えられるため。起票者の判断） | 受け入れ条件 2・11・12 |
| S3 | この課題で、決めた形を API とインフラに作るところまで行う | この要求仕様書を書くときに、開発計画の作業 `github-idp` の触る場所（api・infra）から推した。課題の本文の受け入れ条件は設計の記述だけである | 前提 1。設計承認ゲートでこのプロジェクトの持ち主が確認する（未決の表） |
| S4 | 設計の書き先を platform.md・data.md・detail.md にする | 課題の本文の「受け入れ条件」 | 受け入れ条件 1。開発計画の触る場所にある api.md は、仲介が新しい端点を持つときだけ書き先に含めた |

## リクエスト（原文）

<details>
<summary>課題 #86 の題と本文</summary>

> GitHub のサインイン: Cognito が GitHub を OIDC の IdP として直に受けられないため、仲介する OIDC の IdP を決める
>
> ## 目的
>
> 全体の設計は、Cognito の利用者プールが GitHub を選べる IdP として受け、GitHub でのサインインとログインをつなぐ流れ（`login_links.create`・`logins.create` の `identity_provider=github`）が成り立つ前提に立っている。しかし GitHub の利用者向けの OAuth（OAuth App・GitHub App の利用者の認可）は、Cognito が汎用の OIDC の IdP に要る署名つきの ID token と OIDC の発見の文書を出さない。このままでは GitHub でのサインインも、GitHub のログインのつなぎも作れない。GitHub と Cognito のあいだに入る OIDC の IdP の受け持ちを決め、GitHub の利用者を引き続き使えるようにする。
>
> - [Cognito の OIDC の IdP の要件](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-oidc-idp.html)
> - [GitHub の OAuth の認可](https://docs.github.com/en/apps/oauth-apps/using-oauth-apps/authorizing-oauth-apps)
>
> ## 影響
>
> GitHub でサインインしたい利用者と、GitHub のログインをつなぎたい利用者のすべて。#4（利用者とチーム）の F1 の実装が GitHub の分で止まる。
>
> ## 対象範囲
>
> - 含む: 仲介する OIDC の IdP の形（自前の小さな OIDC の端点を API の側に置くか、既存の部品を使うか、GitHub を外すか）の比べと決定。仲介が出す ID token の主体（GitHub の数値の利用者 ID を `sub` にし、名前の変わる login は使わない）と属性の写し方。署名の鍵の置き場と差し替え。アカウントを選び直す動作（ログインをつなぐ流れの `prompt=login` と `already_linked` の後の選び直しで、GitHub の側の既存のサインインを使わずに別のアカウントを選べるか）を実装の条件に入れること。Cognito の主体の対応の行の `idp`・`subject` の引き元（`identities`）が仲介を通しても同じに取れるかの確かめ
> - 含まない: Google の IdP（Cognito が直に受ける）。ログインをつなぐ流れと失効の手順そのもの（PR #84 で決めた）
>
> ## 受け入れ条件
>
> - 全体の設計（platform.md・data.md・detail.md）に、GitHub のサインインを Cognito へ渡す受け持ちと、その主体の写し方と、アカウントを選び直す動作が書かれている
> - platform.md の「確かめられなかったこと」の GitHub の IdP の行が、確かめた結果で置き換わっている
> - 採らなかった案（GitHub を外す・既存の部品）と理由が決定の記録にある
>
> ## 起票者の推定
>
> - 仲介の候補として「自前の OIDC の端点・既存の部品・GitHub を外す」の 3 つを挙げた（推した出所: PR #84 の cross-review の指摘 r1-9 と、platform.md の「確かめられなかったこと」の GitHub の IdP の行）
> - 主体を GitHub の数値の利用者 ID にする（推した出所: GitHub の login は変えられるため。起票者の判断）
>
> ## 由来
>
> PR #84 の cross-review の指摘 r1-9（docs/design/detail.md の `verifyLoginToLink` の行）。GitHub を Cognito の IdP として直に受けられるかは、承認済みの全体の設計が platform.md の「確かめられなかったこと」に残した未決で、PR #84 の目的（Cognito の主体の対応の行・ログインをつなぐ流れ・外したログインの失効）の外にある。直さないと #4 の GitHub のサインインが作れないため起票する。根拠: Value 9・Value 15（MVV バージョン 2）
>
> ## #84 の cross-review から回した F1 の範囲の案（未決定）
>
> PR #84 の cross-review（2026-11-21）の指摘 r1-7 で、修正担当が「GitHub のサインインと連携は、この課題が決める仲介の OIDC の IdP を登録した設置でだけ出し、#4 は Google だけで受け入れる」と設計を直した（コミット e64c000。`detail.md` の `verifyLoginToLink`・`platform.md` の Cognito と GitHub の IdP の行・`screens.md`・`issue-2-design-auth.md` の #4 の受け入れ条件 (g)）。これは F1（Google か GitHub でサインインできる）の範囲を変える要求の変更なので、PR #84 では決めずに 4be904e で戻した。仲介を決めるまで GitHub の選択肢をどう扱うか（#4 の受け入れを Google だけにするか、この課題を #4 の前に置くか）は、この課題で利用者が決める。

</details>

（書き手: 起票者、日付: 2026-11-21。課題の本文は、PR #84 の cross-review の記録として AI が書いたもので、利用者の指示の原文は含まない）
