# コネクタのサービスごとの条件

[コネクタ](connectors.md) の要望にある 9 つについて、公式のリモート MCP サーバーと API の有無・認証の形・nd-factory のサーバーがログインを持てる条件を、公式の文書で調べた結果である。調べた日は 2026-12-25 で、相手の文書が変われば変わる。

規約の節は、条文を読んだだけの見立てで、法律の専門家の判断ではない。

## 出せるもの・条件つきのもの・出せないもの

| サービス | 分け方 | 公式の MCP サーバー | アプリの登録 | 出すための条件 |
| --- | --- | --- | --- | --- |
| Notion | **出せる** | ある | 自動 | 自社で使う分には無い。ほかの会社へ出すには、[規約が求めること](#notion) を先に満たす。Enterprise のワークスペースは、管理者が使えるアプリを絞れる |
| HubSpot | 条件つき | ある | チームのオーナー | 自社の HubSpot に、MCP のアプリを 1 つ作る |
| Slack | 条件つき | ある | チームのオーナー | 自社のワークスペースに社内アプリを作る。1 つのアプリを他社へ配るには、Marketplace への掲載が要る |
| Google Workspace | 条件つき | ある | チームのオーナー（組織の中だけ） | 自社の Google Cloud のプロジェクトに、組織の中だけのアプリを作る。使えるのは、その組織の Google アカウントだけである（オーナーの決定）。審査は要らない |
| Google Cloud | 条件つき | ある | 同じ | 同じ |
| AWS SSO | **コネクタにしない** | あるが使わない | — | シークレットのテンプレートのまま使う（オーナーの決定） |
| Figma | 条件つき（REST API の読み取りだけ） | あるが**使えない** | チームのオーナー | 自分のチームだけの OAuth アプリを作る |
| カオナビ | 条件つき（ログインの型） | 見つからない | 要らない | 契約した会社が自社で動かす nd-factory で、本人だけが使う。ほかの会社へ出すには、提供元の承諾が要る |
| バクラク | 条件つき（ログインの型） | 見つからない | 要らない | 同じ |

「見つからない」は、公式のサイトと開発者向けの文書を見た範囲のことで、無いと確かめたものではない。

## 認証の形

| サービス | 流れ | token の期限と更新 | 出す道具の案 |
| --- | --- | --- | --- |
| Notion | OAuth 2.1 と PKCE。クライアントは自動の登録（DCR）か、公開の文書（CIMD） | 更新のたびに更新用の token が替わる。最長 180 日。使い終えた token を使うと、接続ごと取り消されうる | 読む: 検索・ページ。書く: ページの作成と更新 |
| HubSpot | OAuth 2.1 と PKCE | 更新のたびに、返った最新の token を保存する | 読む: 顧客・会社・取引。書く: 同じ対象の作成と更新 |
| Slack | OAuth 2.0。アプリの ID は固定で、自動の登録に対応しない | 入れ替えを使うアプリでは 12 時間。更新用の token は 1 回限り | 読む: 検索・会話・利用者。書く: 投稿 |
| Google Workspace | OAuth 2.0。クライアントは先に作る | access token は約 1 時間。更新用の token は、審査前の「テスト」の外部のアプリだけ 7 日で切れる | 読む: 決めたラベルのメール・ドライブ・文書・予定。書く: 文書・予定・メールの下書き |
| Google Cloud | 同じ | 同じ。組織の管理者が、再認証の間隔を決めていることがある | 読む: BigQuery・ログ。書く: BigQuery の実行 |
| Figma | OAuth 2.0 | 更新用の token がある | 読む: ファイル・コメント・画像 |

道具は案で、名前と数は種類ごとの Issue で、相手の一覧を読んで決める。

## REST API の種類

公式の MCP サーバーを使えない種類（今は Figma）は、宣言の道具を中継が REST API の GET に写す。Claude Code とは名のらない。

| 決まり | 理由 |
| --- | --- |
| 道具ごとに、送る先の URL の型・説明・引数の形を宣言に持つ。URL の `{名前}` を渡す値で埋め、残りの値を問い合わせの文字列にする。引数の形に合わない値と、path が型から外れる値は、送らずに断る | 宣言した読み取りのほかの経路へ送らない |
| 送るのは GET だけで、書く道具は宣言できない | 書く経路が無いので、確認も要らない |
| 道具の一覧は宣言から出す。相手から読まず、保存もしない | 相手に一覧が無い。説明は nd-factory のもので、相手が後から変えられない |
| 応答は 4 MB まで返す。超えたら返さずに、分けて読むよう伝える | 大きいファイルで、関数のメモリを使い切らない |
| 401 と、本文が token の無効か期限切れを告げる 403 では、token を 1 回だけ更新して送り直す。ほかの 4xx は、つなぎ直しを求めずに相手の理由を返す | Figma は、token の期限切れを 403 で返す |

Figma の道具は、ファイル（`figma-get-file`）・ファイルの一部（`figma-get-nodes`）・コメント（`figma-get-comments`）・画像（`figma-get-images`）の 4 つである。画像の道具が返すのは画像の URL で、中継は画像そのものを取りに行かない。URL は 30 日の間、ログインしなくても開ける。

## サービスごとの根拠

### Notion

- 宣言の URL と権限は、Notion の公開の設定（`/.well-known/oauth-authorization-server`）から、道具の名前は[公式の文書](https://developers.notion.com/guides/mcp/mcp-supported-tools)から 2026-12-25 に写した。Notion の権限は `default` の 1 つだけで、読むだけの権限は無い。読むだけにするのは中継である
- [MCP のクライアントの作り方](https://developers.notion.com/guides/mcp/build-mcp-client) が、第三者のクライアントのつなぎ方・自動の登録・更新の決まりを書く。同じ接続の更新を 2 つ同時に行わないこと、とある
- [MCP の管理](https://www.notion.com/help/notion-mcp) に、管理者がつなげるアプリを選ぶ機能がある
- [開発者向けの規約](https://notion.notion.site/Developer-Terms-ba4131408d0844e08330da2cbb225c20)（2026-04-02 の改訂版）の本文を、2026-12-29 に第 1 条から第 18 条まで読んだ。**nd-factory の使い方は、禁じられた使い方（第 3.1 条）に当たらない見立てである。** ほかの人に使わせる連携には開発者の義務が掛かるので、ほかの会社へ出す前に、下の表の「出す前に要ること」を満たす

| 条文 | 求めること | nd-factory の使い方 |
| --- | --- | --- |
| 前文・第 1.1 条 | Notion の API を使い、第三者が使う連携を配る人に掛かる | 当たる。Notion の MCP サーバーも、Notion が出す API に含まれると読む |
| 第 3.1 条 (l) | 利用者の token や認証情報を、利用者から求めたり受け取ったりしない | 当たらない見立て。本人が Notion の許可のページで許可し、token は Notion が nd-factory へ出す。本人に token を貼らせない |
| 第 3.1 条 (k) | 連携で得た中身を、特定の人向けでない AI の開発・改善・学習に使わない | 当たらない。中継は中身を保存せず、学習にも使わない。渡した先の Claude での扱いは、本人の Claude の契約と設定による |
| 第 3.1 条 (i)・第 2.1 条 | 本人の同意なしに中身を集めない・保存しない。連携の機能のためだけに使う | 当たらない。本人がつないだ後の、本人のセッションの呼び出しだけを通す |
| 第 3.1 条 (f)・(g) | 呼び出しの上限を超えない。中身をまとめて抜き出さない | 当たらない。呼び出しは 1 回ずつで、中継が自分から読むのは、1 日 1 回の道具の一覧だけである |
| 第 3.1 条 (c)・(h)・(j) | Notion と競合するものを作らない。契約のプランの制限を避けない | 当たらない。本人の権限とプランのまま呼ぶ |
| 第 4.1〜4.4 条 | 中身を守り、利用者と直に規約を結び、プライバシーポリシーを示し、問い合わせと削除の求めに応じる | **出す前に要ること。** 切断で token を消す形はある。ほかの会社へ出すときの規約とプライバシーポリシーは、まだ無い |
| 第 5.9 条 | Notion の推薦・提携と受け取れる言い方をしない。ブランドの指針を守る | **出す前に要ること。** フロントには名前だけを出す |
| 第 7.2 条・第 8 条・第 13 条 | Notion は、予告なしに API を止め、規約を変えられる | 種類のトグル `connectors.notion` で止める |

### HubSpot

- [正式版の知らせ](https://developers.hubspot.com/changelog/remote-hubspot-mcp-server-is-now-generally-available) は 2026-04-13 である。[つなぎ方](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server) に、先にアプリを作り PKCE を使うとある
- [開発者の規約](https://legal.hubspot.com/hs-developer-terms) は、顧客の許可・token を消すこと・モデルの学習に使わないことを求める
- 宣言の値は、2026-12-30 に次から写した。MCP サーバーの URL は[つなぎ方](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server)、許可のページと token の URL は HubSpot の公開の設定（`https://mcp.hubspot.com/.well-known/oauth-authorization-server`）、取り消しの URL は [API の文書](https://developers.hubspot.com/docs/api-reference/latest/authentication/oauth-tokens/revoke-token)、道具の名前は[道具の一覧](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/remote-mcp-server-tools)である
- 権限は宣言に書かない。[アプリの作り方](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/create-a-custom-mcp-connector)に、権限はアプリでは決めず、道具と、本人が許可のページで選ぶもので決まるとある。読むだけにするのは中継である
- 道具は `search_crm_objects`・`get_crm_objects`（読む）と `manage_crm_objects`（作成と更新）の 3 つである。どれも対象の種類を引数で受けるので、顧客・会社・取引のほか、チケットや活動の記録にも届く。届く範囲は、HubSpot での本人の権限と、許可のページで選んだものまでである
- 渡す値の形は公開の文書に無いので、書く道具に `target` を付けない。確認には、宛先の指定が無いことと、渡す値の全部が出る
- 取り消しの API の説明には、更新用の token を取り消すとだけある。access token の取り消しを HubSpot が断れば、[消し方](connectors.md#消し方) の決まりで「届かなかった」と出る。access token の期限は 30 分である
- 1 つのアプリを他社の HubSpot でも使えるかは、確かめられていない。チームごとに登録する形なら、要らない

### Slack

- [Slack の MCP サーバー](https://docs.slack.dev/ai/slack-mcp-server/) は「Only Marketplace apps and internal apps can use the Slack MCP server.」と書く
- 社内アプリは、作ったワークスペースだけで使える。nd-factory を他社へ出すときも、チームのオーナーが自社のアプリを作れば当たらない見込みだが、「他社のサーバーで動く社内アプリ」の扱いは Slack に確かめる
- [API の規約](https://slack.com/terms-of-service/api) は、取ったデータの LLM の学習への利用と、永続する写しを禁じる。中継は中身を保存しない

### Google Workspace と Google Cloud

- [Workspace の MCP サーバー](https://developers.google.com/workspace/guides/configure-mcp-servers) は、Gmail・ドライブ・ドキュメント・スプレッドシート・スライド・カレンダー・Chat・ToDo に分かれている。[Google Cloud の対応の一覧](https://docs.cloud.google.com/mcp/supported-products) に BigQuery などがある。[Google Cloud の側](https://docs.cloud.google.com/mcp/authenticate-mcp) は、自動の登録に対応しない
- 宣言の値は、2027-01-01 に次から写した。MCP サーバーの URL と権限は上のつなぎ方、道具は [ドライブ](https://developers.google.com/workspace/drive/api/reference/mcp)・[ドキュメント](https://developers.google.com/workspace/docs/api/reference/mcp)・[スプレッドシート](https://developers.google.com/workspace/sheets/api/reference/mcp)・[スライド](https://developers.google.com/workspace/slides/api/reference/mcp) の一覧、許可・token・取り消しの URL は Google の公開の設定（`https://accounts.google.com/.well-known/openid-configuration`）である
- URL は `/mcp/v1` でなく `/mcp/v1self` にする。`/mcp/v1` は、Google が求める承認を利用者に見せて答えられる相手のためのもので、中継はその形（form elicitation）を持たない。`/mcp/v1self` は、Google の承認が要る結果を [除いて返す](https://developers.google.com/workspace/guides/mcp-elicitation)
- Gmail の本文とドライブの全体は、制限付きの権限である。不特定の人が使うアプリがサーバーで扱うと、[審査と、12 か月ごとのセキュリティ評価](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) が要る。評価の費用は、公式の文書に額が無い
- [組織の中だけのアプリは、審査の例外](https://support.google.com/cloud/answer/13464323) である。初回はこの形だけを使う
- [利用者データのポリシー](https://developers.google.com/terms/api-services-user-data-policy) は、データを、利用者に見える機能のためだけに使うことを求める
- `cloud-platform` の権限が審査のどの区分に当たるかは、確かめられていない。組織の中だけのアプリなら、区分に関わらず審査は要らない

### AWS SSO（コネクタにしない）

オーナーが 2026-12-25 に、シークレットのテンプレート（SSO の設定ファイル）のまま使うと決めた。サーバーでログインを持つ形は、次の 2 点がはっきりしない。

- [AWS の MCP サーバーの OAuth](https://docs.aws.amazon.com/agent-toolkit/latest/userguide/oauth-authentication.html) は、戻り先が決まった一覧だけで、nd-factory のドメインは入っていない
- IAM Identity Center の [デバイスの許可](https://docs.aws.amazon.com/singlesignon/latest/OIDCAPIReference/API_StartDeviceAuthorization.html) は、手元で動くクライアントのものとして説明され、サーバーが使うことを許すとも禁じるとも書かれていない

### Figma

- [リモートの MCP サーバー](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation) は、カタログに載ったクライアントだけがつなげる。Figma の社員が [フォーラム](https://forum.figma.com/ask-the-community-7/figma-s-mcp-product-57290) で、新しい掲載を止めていると答えている（2026-08-27）
- Claude Code はカタログに載っている。しかし、つなぐのは nd-factory のサーバーなので、Claude Code と名のらない
- [REST API の OAuth アプリ](https://developers.figma.com/docs/rest-api/oauth-apps/) は、自分のチームか組織だけの非公開のものなら、審査が要らない。デザインの書き込みは、REST API に無い
- 同じ文書（2026-12-30 に読んだ）から、次のように作った。本物の Figma ではまだ確かめていない
  - アプリの ID と秘密は HTTP の Basic 認証で送る。更新の URL は、token を受け取る URL と別である。更新用の token は替わらず、access token は 90 日で切れる
  - 認可コードは 30 秒で切れる。Figma のページで許可しなかったときは、戻って来ない
  - 1 人に 1 つのアプリで有効な access token は 1 つだけで、更新すると前のものは使えなくなる
  - 取り消しの URL は書かれていない。切断したら、本人が Figma の設定で接続を解除する
  - アプリに要る権限は `file_content:read` と `file_comments:read` の 2 つ。非公開で公開（Publish）するまで、作った人と管理者のほかは使えない
- 見るだけの席の人が [ファイルと画像を読めるのは、多くて月 20 回](https://developers.figma.com/docs/rest-api/rate-limits/)

### カオナビとバクラク

- カオナビの [公開 API v2](https://developer.kaonavi.jp/api/v2.0/index.html) は、会社ごとの鍵で全員の情報に届く。要望は、これを使わないと決めている
- バクラクには [申請などの API](https://bakuraku.jp/workflow/function/api/) がある。会社の契約で、本人の権限にはならない。勤怠の公開の API は見つからない

## カオナビとバクラクの利用規約

| 問い | カオナビ | バクラク |
| --- | --- | --- |
| 読んだもの | [クラウドサービス共通ご利用規約](https://www.kaonavi.jp/userpolicy/)（2026/10/20 版） | [共通利用規約](https://bakuraku.jp/terms/common/)（2024-09-01）と [API の規約](https://bakuraku.jp/terms/api-terms/) |
| 本人のログインを、第三者が預かれるか | **第 9 条 1 項**: ユーザーアカウントを「第三者に利用させたり、公表、漏洩、流布したりしないように」。承諾で第三者に使わせられるのは「API キーに限り」。**第 14 条 2 項②**: アカウントの「貸与、第三者への漏洩」を禁じる | **第 11 条**: 利用ユーザーに「対してのみ使用させることができる」。**第 12 条**: ID とパスワードを「第三者に開示、貸与することはできません」 |
| 自動で操作してよいか | 名指しで禁じる条文は見つからない。**第 14 条 2 項⑨**（通常利用以外の目的での大量のアクセスや試験的なアクセス）・**⑫**（過度の負荷）・**⑬**（運営を妨げる行為）・**⑯**（会社が不適切と判断する行為）に当たると判断されうる | 名指しで禁じる条文は見つからない。**第 17 条**（運営の妨害・解析・他人の ID の使用など）に当たると判断されうる |
| 違反したとき | **第 14 条 3 項**: 月額の合計の 36 か月分の違約金など | 利用の停止や契約の解除 |

**見立て**

- 契約した会社が、自社の AWS に置いた nd-factory で、社員本人のログインを使うなら、「第三者」に当たらないと読む余地がある。ただし、条文は、AI やほかの会社の部品が使うことに触れていない
- nd-factory をサービスとして他社へ出すと、nd-factory の運営者が、ほかの会社の社員のログインを預かる。条文の「第三者」に当たる見込みが高い
- バクラクの規約は、契約した会社の役員と従業員を「利用ユーザー」とし、その人が使うことを認める。禁じるのは、ユーザー ID とパスワードを第三者に渡すことである。この設計は、どちらも受け取らず、ログインした後の Cookie だけを本人のために持つ
- そこで、契約した会社が自社で動かす nd-factory で本人が使う形は、承諾を先に取らずに作る。ほかの会社へ出す形は、書面の承諾を得てから出す
- 残る危険: 自動の操作が、運営の妨げや不適切な行為と判断されることはありうる。決めた手順だけを、本人の指示のたびに 1 回ずつ行い、まとめて取る操作は作らない。提供元に止めるよう言われたら、種類のトグルで止める

## gcloud のコマンド

| | Google Cloud |
| --- | --- |
| 認証 | OAuth。チームのオーナーが登録した、組織の中だけのアプリ |
| サーバーに残すもの | 更新用の token |
| コンテナへ渡すもの | 1 時間の access token |
| 渡し方 | `gcloud` の設定 `auth/access_token_file` に置き、nd ランタイムが入れ替える |
| MCP の道具 | 相手の MCP サーバーへ、同じ access token を付ける |

- **[クラウドの連携](detail/secrets.md#1-時間の証明oidc) は残す。** 連携は「プロジェクトの全員が同じ権限で使う」、コネクタは「本人の権限で使う」で、決める人も違う。両方があれば、`gcloud` の既定は連携にし、コネクタの分は名前つきの設定で使う。どちらが渡るかは、始めるときのダイアログに出す
- **渡した短い資格情報は AI から読める。** 期限まで最長 1 時間残る。更新用の token は読めない
- 書き込みの確認は、コマンドには掛からない。フロントは、読むだけの権限を勧める
- Google Cloud の SDK の標準の読み方（ADC）は、`gcloud` の access token のファイルを読まない。SDK には連携かシークレットを使う
- AWS の `aws` は、今のシークレットのテンプレート（SSO の設定ファイル）とクラウドの連携のまま使う
- Google Workspace の `gwscli` へ渡す形と、会話に出た URL からつなぐ流れは、[Google への接続](google-connection.md) が持つ

## Google アカウント連携との関係

| 比べる点 | コネクタに置き換える（推す） | PC の Google アカウント連携だけ | 両方を持つ |
| --- | --- | --- | --- |
| 認証の回数 | 1 回 | PC ごとに 1 回 | 選び方で変わる |
| どの PC からも使える | 使える | 使えない | 半分 |
| token の置き場 | サーバー | PC | 2 か所 |
| Google の審査 | 組織の中だけのアプリなので要らない | 要らない | 同じ |
| 本人がすること | 許可だけ（チームが登録済みのとき） | アプリの作成・JSON の受け渡し・URL の貼り付け | 両方を覚える |
| 作る量 | 中継はほかの 7 つと共通 | `gwscli` の中継を別に作る | 最も多い |

置き換える。前の設計が Personal mode のクライアントと URL の貼り付けを選んだのは、`gwscli` の戻り先が `127.0.0.1` だけだったためである。コネクタは、組織の中だけの Web アプリのクライアントを使うので、戻り先を nd-factory にできる。

- チームのオーナーが、自社の Google Workspace の組織に、組織の中だけのアプリを 1 つ登録する。メンバーは許可を押すだけである
- 使えるのは、その組織の Google アカウントだけにする。個人の Google アカウントと、ほかの組織への配布は扱わない。審査と 12 か月ごとの評価が要らなくなる
- 承認の後に、`google-account.md` とそのモックを消し、引き継ぐ決まりを [コネクタ](connectors.md) とこの文書だけに残す

## 提供元に確かめること

どれも、設計の承認の後にオーナーか、契約した会社の担当の人が問い合わせる。

| # | 相手 | 聞くこと | 答えで変わること |
| --- | --- | --- | --- |
| 1 | カオナビ | 契約した会社が自社で動かすシステムが、社員本人のログインの状態を暗号化して預かり、本人の指示で、本人の情報と勤怠を自動で見る形は、第 9 条 1 項と第 14 条 2 項に触れるか。承諾を得る手続きはあるか | 断られたら止める |
| 2 | カオナビ | 同じことを、nd-factory の運営者が他社のために行う形ではどうか。本人の権限で使える API か MCP サーバーの予定はあるか | 他社へ出せるか。API があればそちらを使う |
| 3 | LayerX（バクラク） | 1 と同じ形で、本人の申請・打刻まで自動で行うことは、第 11 条・第 12 条・第 17 条に触れるか | 断られたら止める |
| 4 | LayerX（バクラク） | 他社のために行う形ではどうか。勤怠の API か、本人の権限で使える API か MCP サーバーの予定はあるか | 2 と同じ |
| 5 | Slack | 顧客が自社のワークスペースに作った社内アプリの ID と秘密を、他社のサーバーが使う形は、社内アプリとして MCP サーバーを使えるか | 使えなければ、他社へ出すときに Marketplace への掲載が要る |
| 6 | HubSpot | 1 つの MCP のアプリを、他社のアカウントで使えるか | 使えれば、チームごとの登録が要らなくなる |
| 7 | Figma | 自社だけの MCP のクライアントとして載せてもらえるか | 載れば、書き込みと、公式の MCP の道具を使える |

Google は、組織の中だけのアプリを使うので、問い合わせは要らない。

1 と 3 は、作るのを待たせない。念のために聞くもので、聞くかは契約した会社が決める。2 と 4 は、ほかの会社へ出す前に要る。5 も、nd-factory を他社へ出す前に要る。6 と 7 は急がない。

## 似た製品

| 製品 | している形 | 取り込むこと・採らないこと |
| --- | --- | --- |
| [claude.ai のコネクタ](https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities) | オーナーが組織に足し、メンバーが 1 人ずつ認証する。道具ごとに許可を選べる | 分担を取り込む。Claude Code では claude.ai でサインインしたときだけ読み込まれるので、仕組みは使えない |
| [Notion の MCP の管理](https://www.notion.com/help/notion-mcp) | 管理者が、つなげる AI のアプリを選び、選んだもののほかを止める | チームの「止める」を、読み込みでなく呼び出しの時点で効かせる形を取り込む |
| [Bedrock AgentCore の Browser](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/browser-profiles.html) | Cookie をプロフィールに保存し、次のブラウザーで使う | 考え方は同じ。採らない理由は [ログインの型](connectors.md#ログインの型カオナビバクラク) にある |
