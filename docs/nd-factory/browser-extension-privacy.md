# nd-factory Chrome 接続のプライバシーの方針

English version: [Privacy policy](#privacy-policy)

Chrome の拡張機能「nd-factory Chrome 接続」が扱うデータの方針である。2026 年 12 月 31 日に改めた。

この拡張機能は、あなたの nd-factory のセッションの AI が、あなたの Chrome を操作できるようにする。あわせて、あなたが選んだサービスのログインを、nd-factory のコネクタに渡せるようにする。nd-factory は誰でも設置できるサービスで、あなたが追加した nd-factory を運営する人を、下では「運営者」と書く。

## 扱うデータ

あなたが nd-factory のサイトを追加するまでは、何も送らない。アイコンを押したときだけ、追加できるサイトかを示すために、今のタブの URL を読む。この URL は送らない。

サイトを追加すると、この Chrome を登録するために、Chrome の名前（「macOS の Chrome」など）・OS の種類・Chrome を見分けるための公開鍵を、追加したページから運営者へ送る。ページを開いたままなら、追加に続けて自動で登録することがある。「接続」を押すと、下の「送り先」の表にある接続の記録も運営者に残る。どちらも、拡張機能のウィンドウで許可する前に行う。

次の「コネクタに渡すログイン」のほかは、拡張機能のウィンドウで許可するまで、ほかのページの内容を読まず、送らない。許可した後は、接続している間だけ、AI が頼んだ操作に応じて次のものを読み、あなたのセッションへ送る。

- 開いているタブの URL とタイトル
- ページの内容とスクリーンショット。氏名・メール・支払い・健康・位置など、ページにある情報を含みうる
- ページの通信の内容と、Cookie などのログインの情報
- AI がサイトに渡すと決めた、この PC のファイル

接続している間は、操作しているタブから nd-factory とその API への要求に、接続の番号を付ける。AI の操作だと運営者のサーバーが見分け、あなただけができる操作を断るためである。API が Amazon の `amazonaws.com` の下にあるので、同じ `amazonaws.com` の下のほかのサイトへの要求にも付くことがある。番号に、あなたの名前やページの内容は含まない。

追加した nd-factory のページは、AI が新しく開いたタブでだけ読み、操作する。あなたが開いた nd-factory のページは、読みも操作もしない。

### コネクタに渡すログイン

nd-factory のページで、あなたのログインを使うサービスの「接続する」か「再ログイン」を押したときだけ、そのサービスのサイトに送られる Cookie を読み、押した nd-factory のページを通して運営者のサーバーへ送る。拡張機能のウィンドウでの許可は求めない。押していないときは送らない。対象のサイトは拡張機能の中の一覧で決まっていて、ページからは変えられない。選び出すために、この Chrome の Cookie を拡張機能の中で一度に読むが、Google などの認証のサイトを含め、ほかのサイトの Cookie は送らない。

## 使いみち

AI があなたに頼まれた操作を行うことだけに使う。コネクタに渡した Cookie は、あなたのセッションの AI が頼んだときに、運営者のサーバーがそのサービスをあなたとして開くためだけに使い、AI には渡さない。広告・信用の判断・販売には使わない。

## 送り先

| 送り先 | 送るもの |
| --- | --- |
| あなたのセッション（あなたが登録したマシンで動く） | 上の「扱うデータ」。追加した nd-factory のページと中継を通る。中継では、セッションだけが読めるように暗号化する |
| セッションの AI の提供者（Anthropic など、あなたがセッションで使うもの） | AI が読んだ内容。扱いは、その提供者の規約による |
| 運営者 | 登録した Chrome の名前・OS の種類・公開鍵、接続ごとの日時・セッション・AI が書いた目的・AI が開くと伝えたサイトのオリジン・切れた理由。AI の答えなど、会話に残った内容は、nd-factory の会話として扱われる。コネクタに接続したときは、そのサービスの Cookie |
| コネクタで接続したサービス | そのサービスの Cookie。運営者のサーバーが、あなたとしてサービスを開くときに送る |

拡張機能を作る devbasex には、どのデータも送らない。ただし、devbasex が運営する nd-factory を追加したときは、devbasex が上の運営者に当たる。

## 保存

拡張機能がこの PC に保存するのは、Chrome を見分けるための鍵の組と、許可した nd-factory のオリジンだけである。ページの内容・URL・Cookie は保存しない。拡張機能を削除すると消える。

コネクタに渡した Cookie は、運営者のサーバーに暗号化して保存する。サービスが Cookie を替えたら、新しいものに置き換える。nd-factory の設定の「プラグイン」でそのサービスを「切断する」と、すぐに消える。nd-factory を退会したときも消える。運営者のデータベースの控えには、暗号化したまま最長 35 日残る。無効にしただけでは消えない。

運営者の側にある Chrome の登録は、nd-factory の設定の「PC の Chrome」で削除できる。

## やめ方

アイコンの「切断」か、Chrome の帯の「キャンセル」で、すぐに切断できる。Chrome の拡張機能の設定で nd-factory のサイトの許可を外すと、許可したことも忘れる。

## 限定的な使用

この拡張機能が受け取る情報の使用は、限定的な使用の要件を含め、[Chrome ウェブストアのユーザーデータに関するポリシー](https://developer.chrome.com/docs/webstore/program-policies/limited-use) に従う。

## 変更と問い合わせ

方針を変えるときは、このページを書き直す。変更の履歴は [リポジトリ](https://github.com/devbasex/nd-factory/commits/main/docs/nd-factory/browser-extension-privacy.md) で読める。問い合わせは [GitHub の Issue](https://github.com/devbasex/nd-factory/issues) で受ける。Issue は公開されるので、個人の情報を書かない。

## Privacy policy

This policy covers the Chrome extension "nd-factory Chrome Connector". Effective December 31, 2026.

The extension lets the AI in your nd-factory session operate your Chrome. It also lets you pass your sign-in for a service you choose to an nd-factory connector. Anyone can host nd-factory. Below, "the operator" is whoever runs the nd-factory you add.

### Data we handle

Until you add an nd-factory site, nothing is sent. When you click the icon, it reads the URL of the current tab to show whether the site can be added. That URL is not sent.

After you add a site, the page you added sends the operator a name for this Chrome (such as "Chrome on macOS"), the type of operating system, and a public key that identifies this Chrome, in order to register it. If the page is open when you add the site, this can happen automatically. When you click "Connect", the operator also keeps the connection record listed under "Who receives it". Both happen before you allow access in the extension window.

Except for "Sign-in passed to a connector" below, the content of other pages is not read or sent until you allow access in the extension window. After you allow it, and only while connected, the extension reads the following as the AI requests, and sends it to your session:

- URLs and titles of open tabs
- Page content and screenshots, which may include names, messages, payment, health, location, or other information on the page
- Network traffic of the pages, and sign-in information such as cookies
- Files on this PC that the AI decides to give to a site

While connected, the extension adds a connection ID to requests from the operated tabs to nd-factory and its API, so that the operator's server can recognize actions by the AI and refuse those reserved for you. Because the API runs under Amazon's `amazonaws.com`, the ID may also be added to requests to other sites under `amazonaws.com`. The ID does not contain your name or any page content.

Pages of the nd-factory you added are read and operated only in tabs opened for the AI. nd-factory pages you opened yourself are neither read nor operated.

#### Sign-in passed to a connector

Only when you click "Connect" or "Sign in again" on the nd-factory page for a service that uses your sign-in, the extension reads the cookies that are sent to that service's site and sends them to the operator's server through the page you clicked. It does not ask for permission in the extension window for this. Nothing is sent unless you click. The sites are fixed by a list inside the extension, and a page cannot change them. To pick out those cookies, the extension reads the cookies in this Chrome at once within itself, but cookies of other sites, including sign-in sites such as Google, are not sent.

### How we use it

Only to let the AI carry out what you asked. Cookies passed to a connector are used only for the operator's server to open that service as you when the AI in your session asks for it, and are not given to the AI. It is not used for advertising or credit decisions, and it is not sold.

### Who receives it

| Recipient | What |
| --- | --- |
| Your session, running on a machine you registered | The data above. It passes through the nd-factory page you added and a relay. On the relay it is encrypted so that only your session can read it |
| The provider of the AI in your session (such as Anthropic) | What the AI reads. The provider's terms apply |
| The operator | The name, operating system type, and public key of the registered Chrome; the time, session, purpose written by the AI, site origins named by the AI, and end reason of each connection. Anything left in the conversation, such as the AI's answers, is handled as nd-factory conversation data. If you connect a connector, the cookies of that service |
| The service you connected with a connector | The cookies of that service, sent when the operator's server opens the service as you |

Nothing is sent to devbasex, the developer of the extension, unless you add an nd-factory that devbasex runs. In that case devbasex is the operator above.

### Storage

On this PC, the extension stores only a key pair that identifies this Chrome and the nd-factory origins you allowed. It does not store page content, URLs, or cookies. Removing the extension deletes them.

Cookies passed to a connector are stored encrypted on the operator's server, and are replaced when the service issues new ones. They are deleted at once when you click "Disconnect" for the service under "Plugins" in the nd-factory settings, and also when you delete your nd-factory account. Encrypted copies can remain in the operator's database backups for up to 35 days. Turning the connector off does not delete them.

You can delete the registration held by the operator under "Chrome on your PC" in the nd-factory settings.

### How to stop

Click "Disconnect" in the icon window or "Cancel" on Chrome's bar to disconnect at once. Removing the site permission in Chrome's extension settings also makes the extension forget that you allowed it.

### Limited use

The use of information received by this extension will adhere to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/limited-use), including the Limited Use requirements.

### Changes and contact

We update this page when the policy changes; the [history](https://github.com/devbasex/nd-factory/commits/main/docs/nd-factory/browser-extension-privacy.md) is public. Contact us through [GitHub issues](https://github.com/devbasex/nd-factory/issues). Issues are public, so please do not include personal information.
