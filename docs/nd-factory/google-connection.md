# Google への接続を、URL を開いて許可するだけにする

セッションの AI に Google のファイルを使わせるとき、利用者は会話に出た URL を開いて許可するだけで接続を終える。今は、許可の後に開けないページの URL を写し、会話に貼っている。デバイス認証では要る権限を取れないので、nd-factory のサーバーが Google からの戻りを受け、`gwscli` には 1 時間の access token だけを渡す。**できているのは、種類 `google_workspace` の宣言、サーバーの接続・読み取りの処理、[つなぐページ](#つなぐ流れ)、`gwscli` の入口、それに token を渡す中継の口である。** トグル `connectors.google_workspace` は Off で、本物の token をコンテナに渡さない手元の中継ができるまで、利用者に On にしない。今の口は 1 時間の本物の token をセッションに渡すので、先に On にすると、AI が token を読め、書き込む先も確かめられないためである。比べた案は [接続の形](#接続の形) にある。

nd-factory が回す開発（B）のための製品の機能で、Issue は [#3119](https://github.com/devbasex/nd-factory/issues/3119)、見え方は [モック](mock/google-connection/README.md) にある。サーバーでの保管・更新・取り消し・証明は [コネクタ](connectors.md) が持ち、ここでは変えない。

## 承認で決めること

| # | 問い | 推す案 | 理由 |
| --- | --- | --- | --- |
| 1 | デバイス認証を、Google の実物でも確かめるか | 公式の文書が対象外とする権限は、実物で確かめない。[その一覧](#実物で確かめなかった権限) を残す | 実物で試すには、専用のクライアントをオーナーに作ってもらう手間がかかる |
| 2 | 接続の形 | サーバーが戻り先を受ける。Google Workspace のコネクタの接続をそのまま使う | 要る権限を取れて、操作は許可だけで済む（Value 1）。同じ接続を 2 つ作らない（Value 13） |
| 3 | `gwscli` のコマンドも使えるようにするか | 使える。1 時間の token を渡し、権限はドライブと文書の読み取りと、この接続で作ったファイルの書き込みまでにする | 更新用の token を AI に見せずに、`gwscli` を使う要望に応えられる |
| 4 | いつ作るか | 接続と読み取り、それに要るアプリの登録だけを先に作る | 待つ間は URL を貼る手間が続く |
| 5 | コマンドでのファイルの作成を、4 の最初の段から使えるようにするか | 使えるようにする | コマンドの書き込みは、コネクタの書き込みの確認を通らない。確認の仕組みを待っても守りは増えず、後から足すと許可が 2 回になる |

## 今の姿と、変えた後の姿

| | 今 | 変えた後 |
| --- | --- | --- |
| 最初の 1 回だけの準備 | 利用者が 1 人ずつ、自分の Google Cloud にデスクトップ アプリのクライアントを作り、JSON をシークレットに登録する | チームのオーナーが、会社の Google Cloud に組織の中だけのアプリを作り、チームに登録する。メンバーは何もしない |
| つなぐ | 会話の URL を開き、許可し、開けないページの URL を写して会話に貼る。5 分まで | 会話の URL を開き、許可する |
| 使える場所 | つないだコンテナだけ | 本人のどの PC のどのセッションでも |
| 更新用の token | セッションのコンテナの中のファイル。AI から読める | サーバーが暗号化して持つ。AI から読めない |

```mermaid
sequenceDiagram
    participant U as 利用者のブラウザー
    participant C as セッションの gwscli の入口
    participant R as コネクタの中継
    participant A as API
    participant G as Google
    C->>R: 証明を付けて token を求める
    R-->>C: つないでいない。つなぐ URL
    Note over C,U: AI が URL を会話に出し、背景で待つ
    U->>A: URL を開く（nd-factory にサインインした本人）
    A-->>U: Google の許可のページへ移す
    U->>G: 許可する
    G-->>U: nd-factory の戻り先へ移す
    U->>A: 認可コードと state
    A->>R: 認可コードを token に替えて保存する
    C->>R: もう一度、token を求める
    R-->>C: 1 時間の access token
    C->>G: 本物の gwscli が読み取る
```

## 操作ごとの権限と、デバイス認証

**使う操作のほとんどは、デバイス認証では通らない。** Google の [デバイス認証の文書](https://developers.google.com/identity/protocols/oauth2/limited-input-device#allowedscopes)（2026-11-19 更新。2026-12-28 に読んだ）は、使える権限を `email`・`openid`・`profile`・`drive.appdata`・`drive.file`・`youtube`・`youtube.readonly` の 7 つだけと書く。

要る権限は、`gwscli` 1.0.24 の `auth login --print-scope-only` が 2026-12-28 に出したもので、`https://www.googleapis.com/auth/` を省いて書く。デバイス認証の列の根拠は、すべて上の文書である。

| 操作 | `gwscli` の操作 | 要る権限 | デバイス認証 |
| --- | --- | --- | --- |
| ファイルを探す | `drive search_files` | `drive.readonly`・`drive.metadata.readonly` | 通らない |
| 本文を読む・落とす | `drive read_file_content`・`download_file_content` | `drive.readonly` | 通らない |
| 共有範囲を確かめる | `drive get_file_permissions` | `drive.readonly`・`drive.metadata.readonly` | 通らない |
| ドキュメントを読む | `docs read_doc` | `documents.readonly`・`drive.readonly` | 通らない |
| スプレッドシートを読む | `sheets get_values` | `spreadsheets.readonly`・`drive.readonly` | 通らない |
| スライドを読む | `slides read_presentation`・`read_slide_page_thumbnail` | `presentations.readonly`・`drive.readonly` | 通らない |
| ファイルを上げる・新しい版にする・共有する | `drive create_file`・`upload_file_revision`・`share_file` | `drive.file` | 通る。この接続で作ったか開いたファイルだけ |
| どの文書でも書き換える | `docs update_doc`・`sheets update_values`・`slides update_presentation` | `documents`・`spreadsheets`・`presentations` と `drive.file` | 通らない。この接続で作ったファイルだけなら、`drive.file` で足りる |
| メールを読む | `gmail search_threads`・`get_thread` | `gmail.messages.readonly` | 通らない |
| 予定を読む | `calendar list_events` | `calendar.events.readonly` | 通らない |

「`drive.file` で足りる」は、`gwscli docs update_doc --show-scopes` などが、使える権限の 1 つとして `drive.file` を挙げることによる。書き込みは実物で確かめていない。

### 実物で確かめなかった権限

次の権限は、公式の文書の一覧に無いので通らないと判断し、実物では試していない。文書に反して通るとしても、[選んだ形](#接続の形) は変わらない。権限のほかに、コードを写して入れる操作が残るためである。

`drive.readonly`・`drive.metadata.readonly`・`documents`・`documents.readonly`・`spreadsheets`・`spreadsheets.readonly`・`presentations`・`presentations.readonly`・`gmail.messages.readonly`・`calendar.events.readonly`

一覧にある `drive.file` も、デバイス認証では実物で試していない。

## 接続の形

どの案にも、URL を写して貼る操作は無い。

| 案 | 利用者がすること | 要る権限 | 採否と理由 |
| --- | --- | --- | --- |
| **A サーバーが戻り先を受ける** | URL を開き、許可する | すべて取れる | **採る。** スマートフォンでも済む。1 回つなげば、どの PC でも使える |
| B デバイス認証のまま、取れる権限に絞る | URL を開き、コードを入れ、許可する | `drive.file` だけ | 採らない。頼まれた既存のファイルを探せず、読めない |
| C コンテナが待つポートを、利用者の PC まで通す | 同じ PC のブラウザーで許可する | すべて取れる | 採らない。スマートフォンと、別の PC のブラウザーで使えない（Value 3） |
| D 手元の Chrome の拡張機能が、開けないページの URL を拾う | 拡張機能を入れた Chrome で許可する | すべて取れる | 採らない。拡張機能を入れた PC の Chrome だけでしか使えない |
| E 会社の管理者が、サービスアカウントに全員の権限を任せる | 何もしない | すべて取れる | 採らない。1 つの鍵で全員のファイルとメールに届き、本人の許可も無い |

A は、`gwscli` の公式の文書が [外で取った token を渡す方法](https://developers.google.com/workspace/guides/workspace-cli) として挙げる形に当たる。A の代償は次の 2 つである。

- 更新用の token をサーバーで預かる。守りは [保管と更新](connectors.md#保管と更新) と [残る危険](connectors.md#残る危険) にある
- チームのオーナーが、最初の 1 回だけアプリを登録する

## つなぐ流れ

| 決まり | 理由 |
| --- | --- |
| 会話に出す URL は、フロントの `/connect/google-workspace?team=<チーム>` にする。Google の許可のページの URL を、そのまま会話に出さない | Google の URL を渡された別の人が許可すると、その人の Google が、渡した人の nd-factory につながる。フロントの URL なら、開いてサインインした本人につながる |
| 開いたら、ボタンを挟まずに Google へ移す。サインインしていなければ、済ませてから続ける | 押す回数を増やさない（Value 1）。渡る権限は、AI が URL と一緒に示し、Google のページも示す |
| 戻り先は、フロントの 1 つの URL にし、[#2417](https://github.com/devbasex/nd-factory/issues/2417) が作るコネクタの戻り先を使う。Notion と分けない | 同じ処理を 2 つ作らない（Value 13） |
| 始めるときに、`state` と PKCE の値を 10 分だけ保存する。戻ったら、始めた本人のサインインかを確かめ、1 回だけ使う | ほかの人のブラウザーに始めさせた許可を、受け付けない |
| 認可コードを読んだら、すぐに URL から消す | ブラウザーの履歴に残さない。コードは 1 回しか使えず、アプリの秘密も要る |
| `access_type=offline` と `prompt=consent` を付ける | 付けないと、つなぎ直したときに更新用の token が返らないことがある（[Web アプリの文書](https://developers.google.com/identity/protocols/oauth2/web-server)） |
| 返った `scope` を見て、1 つでも足りなければ保存せず、足りない権限の名前を出す | 利用者は、Google のページで権限を 1 つずつ外せる。黙って保存すると、後の読み取りが理由の分からない失敗になる |

Google につなぐページ（R31）は `apps/web/src/screens/connect-google.tsx` にあり、次の決まりで動く。

- フィーチャートグルと自分のチームを先に確かめる。使えないか、入っていないチームなら、接続もアプリの登録も調べずに 404 を出す
- 新しくつなぐ接続は、URL が指すチームに入れる（[接続とチーム](connector-connections.md#接続とチーム)）
- アカウントグループが 2 つ以上の人には、Google へ移る前にグループを選ばせるが、選んだものは入れ先にも照合にも使わない。1 つの人には何も聞かない
- 今のページは、前からの接続をチームで見分けない。ほかのチームに Google をつないでいる人が開くと、URL のチームにつながずに「つながった」と出すか、ほかのチームの接続をつなぎ直す。ほかのチームの接続がセッションから使われることは無い
- 新しく結ぶ接続は、本人が選んだ範囲を「書く」として保存する。許可に `drive.file` を含むためである（[渡す権限を分ける](#渡す権限を分ける)）
- もうつながっていれば、Google へ移らず「つながった」を出す。再認証が要る接続は、使う範囲を変えずにつなぎ直す
- 始めた記録にチームを入れておき、戻りは始めたページだけが受け取る。「プラグイン」のページから始めた戻りとは混ざらない（[戻りの受け取り](connector-connections.md#戻りの受け取り)）
- 期限切れ・使い終えた許可・始めた本人でない人のサインインは、API が分けて返さない（[接続の操作](connector-connections.md#接続の操作)）ので、1 つの様子で 3 つの理由を並べて出す
- 文言は、ほかの接続とそろえて「接続する」と書く

AI は、URL を会話に出したら、頼まれた読み取りを背景で 5 秒ごとに打ち直し、通ったら続きを進める。30 分で待つのをやめる。待つためのコマンドは足さない。

### 様子

| 様子 | 出すもの | 画像 |
| --- | --- | --- |
| 会話に出た URL | URL・渡る権限・貼り返すものが無いこと | [PC](mock/google-connection/issue-3119-pc-chat.png)・[スマートフォン](mock/google-connection/issue-3119-phone-chat.png) |
| Google へ移る途中 | 会社のアカウントを選ぶこと | [PC](mock/google-connection/issue-3955-pc-loading.webp)・[スマートフォン](mock/google-connection/issue-3955-phone-loading.webp) |
| アカウントグループが 2 つ以上ある | グループを選ぶボタン（入れ先には使わない） | [PC](mock/google-connection/issue-3955-pc-choose.webp)・[スマートフォン](mock/google-connection/issue-3955-phone-choose.webp) |
| つながった | 会話の AI が自動で続けること | [PC](mock/google-connection/issue-3955-pc-done.webp)・[スマートフォン](mock/google-connection/issue-3955-phone-done.webp) |
| 許可しなかった | 何も保存していないこと | [PC](mock/google-connection/issue-3955-pc-denied.webp)・[スマートフォン](mock/google-connection/issue-3955-phone-denied.webp) |
| 権限が足りない | 足りない権限の名前 | [PC](mock/google-connection/issue-3955-pc-missing.webp)・[スマートフォン](mock/google-connection/issue-3955-phone-missing.webp) |
| 会社が合わない | 選んだアカウント（Google が返さなければ、確認できなかったこと）と、使える会社。もう一度つなぐ道 | [PC](mock/google-connection/issue-4197-pc-mismatch.webp)・[スマートフォン](mock/google-connection/issue-4197-phone-mismatch.webp) |
| 会社のドメインが空 | メンバーには、だれに頼むか。オーナーには、登録への道 | メンバー: [PC](mock/google-connection/issue-4197-pc-domain-missing.webp)・[スマートフォン](mock/google-connection/issue-4197-phone-domain-missing.webp)、オーナー: [PC](mock/google-connection/issue-4197-pc-domain-missing-owner.webp)・[スマートフォン](mock/google-connection/issue-4197-phone-domain-missing-owner.webp) |
| 期限切れ・使い終えた許可・始めた本人でない人のサインイン | 3 つの理由と、もう一度つなぐ道 | [PC](mock/google-connection/issue-3955-pc-expired.webp)・[スマートフォン](mock/google-connection/issue-3955-phone-expired.webp) |
| アプリの登録が無い | メンバーには、だれに頼むか。オーナーには、登録への道 | メンバー: [PC](mock/google-connection/issue-3955-pc-unregistered.webp)・[スマートフォン](mock/google-connection/issue-3955-phone-unregistered.webp)、オーナー: [PC](mock/google-connection/issue-3955-pc-unregistered-owner.webp)・[スマートフォン](mock/google-connection/issue-3955-phone-unregistered-owner.webp) |
| そのほかの理由で断られた・結果が分からない | 断られた理由の文か、確認できなかったこと。もう一度つなぐ道 | [PC](mock/google-connection/issue-3955-pc-failed.webp)・[スマートフォン](mock/google-connection/issue-3955-phone-failed.webp) |
| オフライン | つながってから押すこと | [PC](mock/google-connection/issue-3955-pc-offline.webp)・[スマートフォン](mock/google-connection/issue-3955-phone-offline.webp) |

会話に出た URL の画像はモックで、ほかは実装したページである。戻った後に接続を確かめる間は「接続を確認しています」を出す。

フィーチャートグルが Off のときと、自分が入っていないチームの URL を開いたときは、ほかのページと同じく 404 にし（[PC](mock/google-connection/issue-3955-pc-notfound.webp)・[スマートフォン](mock/google-connection/issue-3955-phone-notfound.webp)）、チームの有無もアプリの登録の有無も教えない（Value 9）。

## gwscli のコマンド

**`gwscli` は、デバイス認証にも、`https` の戻り先にも対応していない。** 1.0.24 の `auth login --help` にはどちらの選択肢も無く、公式の文書が挙げるログインは `http://127.0.0.1:<ポート>/` へ戻る形だけである。外で取った token を環境変数 `GWSCLI_OAUTH_TOKEN` で受け取る形には対応している。そこで、接続と更新は nd-factory のサーバーに作り、`gwscli` そのものには手を入れない。

セッションのイメージでは、`gwscli` という名前で小さな入口を置き、本物は別の場所に置く。

| 決まり | 理由 |
| --- | --- |
| 入口は、打たれるたびに [コネクタの証明](connectors.md#コネクタの証明) を付けて中継から token を受け取り、本物の環境変数にだけ入れて動かす | 1 時間で切れても、次に打ったときは新しい token になる。切断とチームの「止める」も、次に打ったときから効く |
| token をファイル・引数・標準出力・標準エラーに書かない。エラーにも載せない | 会話の記録に残さない。引数は、プロセスの一覧から見える |
| つないでいないときは、理由とつなぐ URL を標準エラーに出し、終了コード 1 で終わる | AI が、そのまま会話に URL を出せる |
| 使わせないプロジェクトでは、理由だけを標準エラーに出し、終了コード 1 で終わる。つなぐ URL は出さず、本物も動かさない（[使わせないプロジェクト](#使わせないプロジェクト)） | つないでも使えないためである |
| 証明が無いか、トグル `connectors`・`connectors.google_workspace` が Off なら、本物をそのまま動かす | 新しい形が使えるようになるまで、今の形で接続できる |
| `auth`・`help`・`version` などの、Google を読まない操作は、本物にそのまま渡す。サービスの名前だけを打ったときと、`--help`・`--show-scopes` を付けたときも同じ | 入口が、サービスごとの操作を写して持たない |
| 中継に届かないか、中継が失敗したら、理由を出して終了コード 1 で終わる | 本物を動かすと、つないであるのにログインを求める |

入口は `apps/nd-runtime/session/gwscli.sh` で、証明と中継の宛先を `/run/nd-secrets/connector/` から読む。中継の口は `POST /commands/gwscli`（`apps/api/src/modules/connectors/gwscli.ts`）である。

| 中継の答え | 入口がすること |
| --- | --- |
| 200 と `access_token` | 本物の環境変数に入れて動かす |
| 401（証明が通らない。`connectors` が Off のときを含む）・404（`connectors.google_workspace` が Off） | 本物をそのまま動かす |
| 403 と `message`（つないでいない・再認証・止めている・使わせないプロジェクト・渡せる権限の token が無い） | `message` を出し、1 で終わる |
| 503 | 理由を出し、1 で終わる |

渡したことと断ったことは、道具の呼び出しと同じ操作の記録（`connectors.call`、道具の名前は `gwscli`）に残す。

偽の値を `GWSCLI_OAUTH_TOKEN` に入れて `drive search_files` と `docs read_doc` を打つと、Google が資格情報の誤りを返し、終了コード 1 で終わった。出力に、入れた値は無かった（1.0.24、2026-12-28）。本物の token では確かめていない。

### 使わせないプロジェクト

公開のリポジトリを 1 つでも含むプロジェクトのセッションには、本人が選ぶまで、token も、コネクタの道具の結果も渡さない。AI が、読んだ社内の文書を公開のリポジトリへ push すると、取り消せないためである。

- **この判定は、確かめの部品にできている**（[コネクタの証明](connectors.md#コネクタの証明)）。順の 2 の token を渡す処理も、同じ部品を通す
- 非公開と確かめられないリポジトリは、公開とみなす。シークレットを渡すときの決まり（`apps/api/src/modules/secrets/delivery.ts` の `PrivateRepositoryCheck`）と同じである
- 置く所は、コマンドと道具が共に通る、確かめの部品（`readUsableConnector`）である。ほかの種類のコネクタにも同じく効く。呼び出しのたびに見るので、リポジトリを足すか公開に変えた後は、次の呼び出しから渡さない
- 本人がプロジェクトごとに選ぶ操作は、[プラグインの順の 5](plugins.md#作りの-issue-の分け方) が作る。判定は、`connections.update` で選んだプロジェクトだけを通し、外したプロジェクトにも渡さない

### 渡す権限を分ける

更新用の token を 2 つに分け、許可も別に取る。

| 組 | 権限 | 使う所 | いつ許可するか |
| --- | --- | --- | --- |
| ファイル | `drive.readonly`・`drive.metadata.readonly`・`documents.readonly`・`spreadsheets.readonly`・`presentations.readonly`・`drive.file` | コマンドと、コネクタの道具 | つなぐとき |
| メールと予定 | `gmail.messages.readonly`・`calendar.events.readonly` | コネクタの道具だけ | 読ませるラベルか、予定を使うと決めたとき（[#2427](https://github.com/devbasex/nd-factory/issues/2427)） |

- どの組でも、`openid` と `userinfo.email` を一緒に求める。許可したアカウントの会社を [チームの会社のドメインと照らし](connector-connections.md#接続の操作)、選んだアカウントを本人に出すためである。ファイルには届かない権限なので、下の照らし合わせでは数えない
- **1 つにまとめない。** コマンドに渡した token で Gmail が読めると、[決めたラベルのメールだけを返す守り](connectors.md#外から来た文の守り) を AI が通り抜けられる
- 前の許可をまとめる `include_granted_scopes` は付けない。付けると、新しい token が前に許可した権限も持つ
- **中継は、渡す前に、Google が返した `scope` がファイルの組の中に収まるかを見る。** 外れていれば渡さない。上の 2 つの決まりが Google の側の変更で崩れても、メールの権限は渡らない
- **使える範囲が「読むだけ」なら、`drive.file` を含まない token だけを渡す。** 使える範囲は、本人が選んだ範囲と [チームの上限](connectors.md#コネクタの証明) の狭い方で、中継が渡すたびに見る（`readUsableConnector` の `access`）。本人がつないだ接続は、許可に `drive.file` を含むので、範囲を選ばなければ、初めから「書く」として保存する（宣言の `starts_writable`）。書く範囲を選べるのは本人だけなので、セッションの AI がつなぎ始めた接続は「読むだけ」から始まる
  - コネクタの道具には書くものが無いので、アカウントのページには範囲を選ぶ欄が出ない。本人の選択は、API の `connections.update` で変える
  - チームの上限は、API の `connector_limits.update` で `limit` を `read_only` にすると「読むだけ」になる。チームのページから選んだときは、[まだ効かない](#残る危険)
  - 中継は、更新を求めるときの `scope` を、ファイルの組から `drive.file` を除いた 5 つに絞る。前に受け取った token を使い回すときも、`scope` を見る。`scope` は token と一緒に暗号化して保存し、コネクタの道具と同じ token を使う
  - Google が絞り込みを `invalid_scope` で断っても、接続は「再認証が要る」にしない
  - **返った `scope` に `drive.file` があるか、`scope` が返らなければ、渡さない。** 絞れないと分かったら、「読むだけ」の間は `gwscli` を使えないとし、理由を出して終わる。読み取りはコネクタの道具で行う
- Google での取り消しは、同じ Google Cloud のプロジェクトで許可したものを、[クライアントが違ってもすべて無効にする](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke)。1 つの組だけを外すときは、サーバーの token を消すだけにし、Google へ取り消しを求めるのは、Google Workspace を切断するときにする
- 保存しない token でも、Google へ取り消しを求めない。求めると、前からつながっている接続まで切れる。2 つのチームに同じ Google アカウントをつないでいれば、片方の切断で、もう片方も再認証が要る
- 同じ理由で、[Google Cloud のコネクタ](connector-services.md#gcloud-のコマンド) のアプリは、別の Google Cloud のプロジェクトに作る。同じにすると、片方の切断でもう片方も切れる

## OAuth クライアントと、今のものから替える手順

| | 今 | 変えた後 |
| --- | --- | --- |
| 種類 | デスクトップ アプリ。多くは、本人だけが使える Personal mode | **ウェブ アプリケーション** |
| 使える人 | 作った本人 | 会社の Google Workspace の組織の人。審査は [要らない](https://support.google.com/cloud/answer/13464323) |
| 渡し方 | シークレット `GWSCLI_OAUTH_CLIENT_FILE` | チームの「コネクタ」のページの、アプリの登録 |

**今のクライアントは作り替えられず、新しく作る。** デスクトップ アプリには `https` の戻り先を登録できない。Personal mode のプロジェクトは、[組織の中だけのアプリに変えられない](https://support.google.com/cloud/answer/13464323)。デバイス認証を採ったときも、[「テレビと入力が限られたデバイス」の種類](https://developers.google.com/identity/protocols/oauth2/limited-input-device) を新しく作ることになる。

チームのオーナーが、最初の 1 回だけ行う。手順は、チームの「コネクタ」のページにも出す。

1. 会社の組織に Google Cloud のプロジェクトを作り、Drive・Docs・Sheets・Slides の API と、それぞれの MCP のサービス（`drivemcp.googleapis.com` など）を有効にする
2. Google Auth Platform の「対象」を「内部」にし、「データアクセス」にファイルの組の 6 つの権限と、`openid`・`userinfo.email` を足す
3. 「クライアント」で「ウェブ アプリケーション」を作る。ページに出ている戻り先の URL を登録し、**「Use this client for an AI-powered agent」を選ぶ。** 選ばないと、Google の MCP サーバーが token を [断る](https://developers.google.com/workspace/guides/configure-mcp-servers)
4. クライアントの ID と秘密を、nd-factory のチームの「コネクタ」のページに登録する

会社の設定によっては、管理者がこのアプリを許可する操作も要る。

利用者は、新しい形で読み取りが通った後に、今のものを片付ける。片付けなくても、新しい形は動く。

1. 前にログインしたコンテナが残っていれば、`gwscli auth logout` を打つ
2. シークレット `GWSCLI_OAUTH_CLIENT_FILE` を消す
3. Google Cloud のコンソールで、前のクライアントを消す

## Skill の案内

直すのは devbasex/ai-plugins の `url-login`（「Google の認証（gwscli）」）と `document-systems`（`references/google-workspace.md`）である。新しい形が使えるようになってから直す。

| 場面 | 案内すること |
| --- | --- |
| nd-factory のセッション | 頼まれた読み取りをそのまま打つ。つなぐ URL が出たら、渡る権限と一緒に会話へ出し、背景で待つ |
| ほかの環境で、ブラウザーが同じマシンにある | `gwscli auth login` の URL を開いて許可する。戻りは自動で届く |
| ほかの環境で、ブラウザーが別のマシンにある | 待っているポートを、ブラウザーのあるマシンから SSH などで通してから許可する |

- 戻り先の URL を写して貼る手順は、Google の案内から消す。`url_login.py` の `start`・`finish`（1 時間だけの許可）も、貼る操作なので Google の案内から消す
- `gws`・MCP サーバーなど、Google の `gwscli` のほかの案内は変えない
- セッションに渡す案内（`apps/nd-runtime/session/google-files.md`）は、先に直してある。コネクタの道具を先に使い、コマンドが要るときだけ `gwscli` を使う。つなぐ手順も、この案内だけで終わる

## token を残さないこと

| 場所 | 守り | 確かめ方 |
| --- | --- | --- |
| 会話の記録 | 入口が token を出力しない | 接続と読み取りの後に、渡した token の値と、Google の token の形を記録のファイルから探す。見つけた数だけを出し、値は出さない |
| サーバーとセッションのログ | 中継は、送信の失敗を例外の名前だけで残す。Google の access token と更新用の token の形は、ログの伏せ字（`packages/contracts/data/secret-shapes.json`）が伏せる | 同じ形でログを探す |
| Issue | AI の手元に token の値が出てこないので、書き写すものが無い | 同じ形で、接続の後に書いた Issue の本文とコメントを探す |
| 操作の記録 | だれの・どのセッションに・いつ渡したかだけを残す | API のテスト |

更新用の token は `connector-fn` の外へ出ない。応答に載らないことを、中継のテストで見る。

## 残る危険

| 残るもの | 扱い |
| --- | --- |
| **個人の Google アカウントでは、新しい形を使えない** | 使えるのは、アプリを登録した組織のアカウントだけである（2026-12-25 のオーナーの決定。この設計では変えない）。Skill から貼る手順を消すと、個人のアカウントでは、ブラウザーと同じマシンか、ポートを通せるときだけつなげる |
| 渡した access token を、AI は読もうと思えば読める | 動いている `gwscli` の環境変数に入るためである。最長 1 時間、ドライブの全体を読める。渡した後に、切断するか、上限を「読むだけ」に変えるか、リポジトリを公開に変えても、渡し終えた token は期限まで使える。Gmail には届かず、更新用の token も読めない |
| コマンドの書き込みは、nd-factory の確認を通らない | チームの上限か本人の選択が「読むだけ」なら、書ける token を渡さない。「書く」のときに届くのは、この接続で作ったか開いたファイルだけである。ただし、AI がファイルを作って外の人に共有することはできる。Google は共有の前に確認を求めるが、答えは標準入力で受けるので、AI が答えられる。Skill は、AI が自分で答えないと決めている |
| **チームのページで「読み取りだけ」を選んでも、`gwscli` の書き込みは止まらない** | 書く道具の無い種類では、フロントが「読み取りだけ」を上限無しとして保存するためである。直すまでは、API で上限を `read_only` にするか、ページの「停止」で読み取りも含めて止める |
| `ndf run` のワーカーも、同じコンテナの `gwscli` を打てる | [書き込みの確認](connectors.md#書き込みの確認) に書いた形と同じで、守りではない |
| 公開のリポジトリを含むプロジェクト | token も道具の結果も渡さない（[使わせないプロジェクト](#使わせないプロジェクト)）。プラグインの順の 5 の後に、本人が使うと選んだプロジェクトでは、読んだ中身の持ち出しは止められない |
| **会社のドメインを登録する欄が、チームのページにまだ無い** | 登録するまで、そのチームではだれもつなげない。「会社のドメインを登録する」から移る「コネクタ」のページでは登録できないので、欄ができるまでは、オーナーが [API](connector-connections.md#チームの会社の操作) で登録する |
| サーバーが止まると、`gwscli` も使えない | 理由を出して終わる。Google のファイルを読むほかの作業は止めない |

### 確かめていないこと

| こと | 違ったときに起きること | 確かめる時期 |
| --- | --- | --- |
| 会社の組織の本物のアプリでの、許可・更新・読み取り | 流れを直す | 下の順の 2 の後。オーナーがアプリを登録して 1 回通す |
| 2 つの組を同じアプリで許可したとき、更新で返る権限が混ざらないか | 混ざれば、中継が渡すのを止め、コマンドが使えなくなる。メールと予定のアプリを、別のプロジェクトに分ける | #2427 |
| 更新のときに `scope` を絞って、`drive.file` の無い token を Google から受け取れるか。OAuth の決まり（[RFC 6749 の 6 章](https://www.rfc-editor.org/rfc/rfc6749#section-6)）は認めるが、Google の実物では試していない | 「読むだけ」の間は、`gwscli` を使えない。コネクタの道具では読める | 順の 2 |
| 入口が中継を待つ時間 | 長ければ、中継の側を速くする方法を決める。token をファイルに置く形にはしない | 順の 2 |

費用は、[コネクタの見込み](connectors.md#費用) の呼び出しに、`gwscli` を打つ回数が加わるだけで、新しい資源は無い。

## 作る順

| 順 | Issue | 作るもの | 待つもの |
| --- | --- | --- | --- |
| 1 | [#2421](https://github.com/devbasex/nd-factory/issues/2421) から分けて起票する | チームのアプリの登録（API・ページ・秘密の保管）と、登録したアプリで結んだ接続の token の更新 | #2417 |
| 2 | [#3119](https://github.com/devbasex/nd-factory/issues/3119) | 種類 `google_workspace` の宣言（読む道具だけ）・つなぐ URL とページ・[公開のリポジトリを含むプロジェクトに渡さない判定](#使わせないプロジェクト)・コマンドに渡す token（「読むだけ」なら書けないもの）・`gwscli` の入口・Google の token の伏せ字 | 1・#2417・#3118 |
| 3 | devbasex/ai-plugins に起票する | [Skill の案内](#skill-の案内) | 2 が使えるようになること |
| 4 | [#2427](https://github.com/devbasex/nd-factory/issues/2427) | メールと予定の組・コネクタの道具での書き込み・Google Cloud・`google-account.md` の片付け | 2・#2419・#2421 |

#2417 は #2962 と #3117 を待っている。書き込みの確認（#2419）は待たない。[チームの上限](connector-connections.md#チームの上限の操作) は確かめの部品が読むので、コマンドにも効く。

## 実装で落ちるべきテスト

| 壊し方 | 落ちるテスト |
| --- | --- |
| 始めた本人でない人のサインインで、戻りを受け付ける。同じ `state` を 2 回使う | API のテスト |
| 足りない権限のまま保存する | API のテスト |
| 会社の違うアカウントか、会社のドメインが空のチームで、接続か token を保存する。つなぎ直しで断ったときに、前の接続か token を変える | API のテスト |
| ファイルの組の外の権限を持つ token を、コマンドに渡す | 中継のテスト |
| 公開のリポジトリを含むか、非公開と確かめられないリポジトリを含むプロジェクトのセッションに、本人が選んでいないのに token か道具の結果を渡す | 中継のテスト |
| チームの上限か本人の選択が「読むだけ」のときに、`drive.file` を含むか、`scope` の分からない token を渡す | 中継のテスト |
| 使わせないプロジェクトで、入口がつなぐ URL を出すか、本物を動かす | セッションのイメージのテスト |
| 更新用の token を応答に載せる。token をログに残す | 中継のテスト |
| 切断・チームの「止める」・セッションの停止の後に、token を渡す | 中継のテスト |
| 入口が、token を引数・出力・ファイルに書く。トグルが Off のときに今の形で動かない | セッションのイメージのテスト |
| URL を開いて許可した後に、読み取りが通らない | 偽の Google での結合テスト |
| どれかの[様子](#様子)が、PC とスマートフォンの幅で崩れる。貼り付ける欄が出る | e2e |

## MVV に沿うか

- **沿う**: 操作を減らす（Value 1）、スマートフォンでも済む（Value 3）、同じ接続と戻り先を 2 つ作らない（Value 13）、公式の CLI をそのまま使う（Value 15）、チームの有無を外に見せない（Value 9）
- **気を付ける**: サーバーが預かる token が増える。クライアントの秘密と戻り先の実際の値は、リポジトリに置かない（Value 7）
