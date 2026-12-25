# コネクタのサービスごとの条件

[コネクタ](connectors.md) の初回の 9 つについて、公式のリモート MCP サーバーと API の有無・認証の形・nd-factory のサーバーがログインを持てる条件を、公式の文書で調べた結果である。調べた日は 2026-12-25 で、相手の文書が変われば変わる。

規約の節は、条文を読んだだけの見立てで、法律の専門家の判断ではない。

## 出せるもの・条件つきのもの・出せないもの

| サービス | 分け方 | 公式の MCP サーバー | アプリの登録 | 出すための条件 |
| --- | --- | --- | --- | --- |
| Notion | **出せる** | ある | 自動 | 無い。Enterprise のワークスペースは、管理者が使えるアプリを絞れる |
| HubSpot | 条件つき | ある | チームのオーナー | 自社の HubSpot に、MCP のアプリを 1 つ作る |
| Slack | 条件つき | ある | チームのオーナー | 自社のワークスペースに社内アプリを作る。1 つのアプリを他社へ配るには、Marketplace への掲載が要る |
| Google Workspace | 条件つき | ある | チームのオーナー（組織の中だけ） | 自社の Google Cloud のプロジェクトに、組織の中だけのアプリを作る。使えるのは、その組織の Google アカウントだけである（オーナーの決定）。審査は要らない |
| Google Cloud | 条件つき | ある | 同じ | 同じ |
| AWS SSO | 条件つき | ある | 要らない | IAM Identity Center のログインを、サーバーで動く nd-factory が持ってよいかを AWS に確かめる |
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
| AWS SSO | IAM Identity Center のデバイスの許可 | ログインは、組織が 15 分〜90 日で決める。渡す資格情報は 1 時間以内 | 権限は、選んだ権限セットで決まる |
| Figma | OAuth 2.0 | 更新用の token がある | 読む: ファイル・コメント・画像 |

道具は案で、名前と数は種類ごとの Issue で、相手の一覧を読んで決める。

## サービスごとの根拠

### Notion

- [MCP のクライアントの作り方](https://developers.notion.com/guides/mcp/build-mcp-client) が、第三者のクライアントのつなぎ方・自動の登録・更新の決まりを書く。同じ接続の更新を 2 つ同時に行わないこと、とある
- [MCP の管理](https://www.notion.com/help/notion-mcp) に、管理者がつなげるアプリを選ぶ機能がある
- 開発者向けの規約の本文は、ページを開けず読めていない。順の 3 を出す前に読む

### HubSpot

- [正式版の知らせ](https://developers.hubspot.com/changelog/remote-hubspot-mcp-server-is-now-generally-available) は 2026-04-13 である。[つなぎ方](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server) に、先にアプリを作り PKCE を使うとある
- [開発者の規約](https://legal.hubspot.com/hs-developer-terms) は、顧客の許可・token を消すこと・モデルの学習に使わないことを求める
- 1 つのアプリを他社の HubSpot でも使えるかは、確かめられていない。チームごとに登録する形なら、要らない

### Slack

- [Slack の MCP サーバー](https://docs.slack.dev/ai/slack-mcp-server/) は「Only Marketplace apps and internal apps can use the Slack MCP server.」と書く
- 社内アプリは、作ったワークスペースだけで使える。nd-factory を他社へ出すときも、チームのオーナーが自社のアプリを作れば当たらない見込みだが、「他社のサーバーで動く社内アプリ」の扱いは Slack に確かめる
- [API の規約](https://slack.com/terms-of-service/api) は、取ったデータの LLM の学習への利用と、永続する写しを禁じる。中継は中身を保存しない

### Google Workspace と Google Cloud

- [Workspace の MCP サーバー](https://developers.google.com/workspace/guides/configure-mcp-servers) は、Gmail・ドライブ・ドキュメント・スプレッドシート・スライド・カレンダー・Chat・ToDo に分かれている。[Google Cloud の対応の一覧](https://docs.cloud.google.com/mcp/supported-products) に BigQuery などがある。[Google Cloud の側](https://docs.cloud.google.com/mcp/authenticate-mcp) は、自動の登録に対応しない
- Gmail の本文とドライブの全体は、制限付きの権限である。不特定の人が使うアプリがサーバーで扱うと、[審査と、12 か月ごとのセキュリティ評価](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) が要る。評価の費用は、公式の文書に額が無い
- [組織の中だけのアプリは、審査の例外](https://support.google.com/cloud/answer/13464323) である。初回はこの形だけを使う
- [利用者データのポリシー](https://developers.google.com/terms/api-services-user-data-policy) は、データを、利用者に見える機能のためだけに使うことを求める
- `cloud-platform` の権限が審査のどの区分に当たるかは、確かめられていない。組織の中だけのアプリなら、区分に関わらず審査は要らない

### AWS SSO

- [AWS の MCP サーバーの OAuth](https://docs.aws.amazon.com/agent-toolkit/latest/userguide/oauth-authentication.html) は、自動の登録を持つが、戻り先は決まった一覧だけである。nd-factory のドメインは入っていない
- そこで、[同じ文書](https://docs.aws.amazon.com/signin/latest/userguide/aws-mcp-server.html) にある、IAM の資格情報から 1 時間の token を作る道を使う。人の操作を挟まない
- 元の資格情報は、IAM Identity Center の [デバイスの許可](https://docs.aws.amazon.com/singlesignon/latest/OIDCAPIReference/API_StartDeviceAuthorization.html) で得る。ログインの長さは [組織が決める](https://docs.aws.amazon.com/singlesignon/latest/userguide/configure-user-session.html)
- 文書は、この許可を、手元で動くクライアントのものとして説明する。サーバーの nd-factory が使うことを、許すとも禁じるとも書かれていない
- 使えないと分かったときは、[1 時間の証明](detail/secrets.md#1-時間の証明oidc) によるクラウドの連携を勧め、AWS SSO のコネクタは出さない

### Figma

- [リモートの MCP サーバー](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation) は、カタログに載ったクライアントだけがつなげる。Figma の社員が [フォーラム](https://forum.figma.com/ask-the-community-7/figma-s-mcp-product-57290) で、新しい掲載を止めていると答えている（2026-08-27）
- Claude Code はカタログに載っている。しかし、つなぐのは nd-factory のサーバーなので、Claude Code と名のらない
- [REST API の OAuth アプリ](https://developers.figma.com/docs/rest-api/oauth-apps/) は、自分のチームか組織だけの非公開のものなら、審査が要らない。デザインの書き込みは、REST API に無い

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

## 提供元に確かめること

どれも、設計の承認の後にオーナーか、契約した会社の担当の人が問い合わせる。

| # | 相手 | 聞くこと | 答えで変わること |
| --- | --- | --- | --- |
| 1 | カオナビ | 契約した会社が自社で動かすシステムが、社員本人のログインの状態を暗号化して預かり、本人の指示で、本人の情報と勤怠を自動で見る形は、第 9 条 1 項と第 14 条 2 項に触れるか。承諾を得る手続きはあるか | 断られたら止める |
| 2 | カオナビ | 同じことを、nd-factory の運営者が他社のために行う形ではどうか。本人の権限で使える API か MCP サーバーの予定はあるか | 他社へ出せるか。API があればそちらを使う |
| 3 | LayerX（バクラク） | 1 と同じ形で、本人の申請・打刻まで自動で行うことは、第 11 条・第 12 条・第 17 条に触れるか | 断られたら止める |
| 4 | LayerX（バクラク） | 他社のために行う形ではどうか。勤怠の API か、本人の権限で使える API か MCP サーバーの予定はあるか | 2 と同じ |
| 5 | AWS | サーバーで動く自社のアプリが、IAM Identity Center のデバイスの許可で得たログインを、本人の代わりに持ってよいか。MCP サーバーの OAuth の戻り先に、自社のドメインを足せるか | 使えなければ、AWS SSO のコネクタを出さず、クラウドの連携を勧める |
| 6 | Slack | 顧客が自社のワークスペースに作った社内アプリの ID と秘密を、他社のサーバーが使う形は、社内アプリとして MCP サーバーを使えるか | 使えなければ、他社へ出すときに Marketplace への掲載が要る |
| 7 | HubSpot | 1 つの MCP のアプリを、他社のアカウントで使えるか | 使えれば、チームごとの登録が要らなくなる |
| 8 | Figma | 自社だけの MCP のクライアントとして載せてもらえるか | 載れば、書き込みと、公式の MCP の道具を使える |

Google は、組織の中だけのアプリを使うので、問い合わせは要らない。

1 と 3 は、作るのを待たせない。念のために聞くもので、聞くかは契約した会社が決める。2 と 4 は、ほかの会社へ出す前に要る。5 は順の 9、6 は nd-factory を他社へ出す前に要る。7 と 8 は急がない。
