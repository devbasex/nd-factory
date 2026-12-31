# ストアの欄に入れる文

拡張機能を Chrome ウェブストアに出すときに、[デベロッパー ダッシュボード](https://chrome.google.com/webstore/devconsole) の欄へ貼る文と、選ぶ値である。手順は [ストアに出す手順](../browser-extension-store.md) にある。どの文も公開してよい中身で、審査だけに使う試験用のアカウントは書かない。

欄の名前は、2026-12-25 に読んだ [公式の文書](https://developer.chrome.com/docs/webstore/publish) の英語の名前である。図の欄には、日本語のダッシュボードの名前と、図の寸法（ピクセル）も書く。

## Store listing

名前と短い説明は、zip の中の文言（`apps/browser-extension/public/_locales/`）から入るので、ここでは入れない。

| 欄 | 入れる値 |
| --- | --- |
| Category | Developer Tools |
| ショップ アイコン（Store icon）128x128 | `apps/browser-extension/public/icon-128.png` |
| スクリーンショット（Localized screenshots）1280x800、日本語 | [ja-1-add.png](ja-1-add.png)・[ja-2-allow.png](ja-2-allow.png)・[ja-3-disconnect.png](ja-3-disconnect.png) の順 |
| スクリーンショット（Localized screenshots）1280x800、英語 | [en-1-add.png](en-1-add.png)・[en-2-allow.png](en-2-allow.png)・[en-3-disconnect.png](en-3-disconnect.png) の順 |
| プロモーション タイル（小）（Small promo tile）440x280 | [promo.png](promo.png) |
| Marquee promo tile・動画 | 入れない |
| Homepage URL | `https://github.com/devbasex/nd-factory` |
| Support URL | `https://github.com/devbasex/nd-factory/issues` |
| Mature content | オフ |

### 詳しい説明（日本語）

```text
nd-factory のセッションの AI が、この PC の Chrome を操作できるようにする拡張機能です。Web ページを開く、クリックする、文字を入力する、表示を確かめるといった作業を、会話から AI に頼めます。

使うには、nd-factory のアカウントと、動いているセッションが必要です。nd-factory は、開発の作業を AI に任せるためのオープンソースの Web サービスです。

使い方
1. nd-factory のページを開き、拡張機能のアイコンから「この nd-factory を使う」を選びます。
2. 会話で AI に頼み、「接続」を押します。
3. 初めての接続では、拡張機能のウィンドウで「すべてのサイトを許可して接続」を押します。次からは、AI が頼むと自動で接続します。

許可する前に知っておくこと
・AI は、ログイン中のあなたとして、開いているどのタブも操作できます。ページの内容、URL、Cookie を読み、この PC のファイルをサイトに渡すこともできます。
・nd-factory のページでサービスの「接続する」か「再ログイン」を押すと、そのサービスの Cookie だけを、追加した nd-factory のサーバーに預けます。
・AI が読み取った内容は、暗号化して、あなたのセッションだけに送ります。広告には使わず、販売もしません。
・追加した nd-factory のページは、AI が新しく開いたタブでだけ操作できます。承認など、あなただけができる操作は、サーバーが断ります。
・接続中は、操作できるタブのアイコンに「AI」と表示し、Chrome も警告の帯を表示します。
・アイコンの「切断」か、帯の「キャンセル」で、いつでも切断できます。

あなたが追加した nd-factory のページのほかは、この拡張機能に接続を頼めません。

Google Chrome は Google LLC の商標です。
```

### 詳しい説明（英語）

```text
Lets the AI in your nd-factory session operate Chrome on this PC. From the conversation, you can ask the AI to open web pages, click, type, and check what is on the screen.

You need an nd-factory account and a running session. nd-factory is an open-source web service for handing software development work to AI.

How to use
1. Open your nd-factory page, click the extension icon, and choose "Use this nd-factory".
2. Ask the AI in the conversation, then click "Connect".
3. The first time, click "Allow all sites and connect" in the extension window. After that, it connects automatically when the AI asks.

Before you allow it
- The AI can operate every open tab, signed in as you. It can read page content, URLs, and cookies, and can give files on this PC to sites.
- When you click "Connect" or "Sign in again" for a service on your nd-factory page, only the cookies of that service are stored on the server of the nd-factory you added.
- What the AI reads is encrypted and sent only to your own session. It is not used for advertising and is not sold.
- The AI can operate pages of the nd-factory you added only in tabs opened for it. The server refuses actions reserved for you, such as approvals.
- While connected, the icon shows "AI" on tabs the AI can operate, and Chrome shows its own warning bar.
- You can disconnect at any time with "Disconnect" in the icon window or "Cancel" on the bar.

Only the nd-factory pages you have added can ask this extension to connect.

Google Chrome is a trademark of Google LLC.
```

## Privacy practices

審査する人が読む欄なので、英語の文を貼る。日本語は、出す前に中身を確かめるための訳である。

### Single purpose description

```text
Lets the AI in the user's own nd-factory session operate the user's Chrome, after the user adds their nd-factory site and allows it in the extension window. It also lets the user hand their sign-in for a chosen service to that same nd-factory, so the AI can use the service for them.
```

利用者が自分の nd-factory のサイトを足し、拡張機能の窓で許した後に、その人の nd-factory のセッションの AI が、その人の Chrome を操作できるようにする。あわせて、AI がその人のためにサービスを使えるよう、選んだサービスのログインを同じ nd-factory に渡せるようにする。

### 権限の理由

#### `activeTab`

```text
When the user clicks the extension icon, we read the URL of the current tab to show whether that site can be added as the user's nd-factory. No other tab is read this way.
```

アイコンを押したときに、今のタブの URL を読み、そのサイトを nd-factory として足せるかを出す。ほかのタブは、この権限では読まない。

#### `scripting`

```text
We inject one bundled script (page.js) into the nd-factory sites the user has added, and only those. It passes messages between the nd-factory page and the extension.
```

利用者が足した nd-factory のサイトにだけ、同梱のスクリプト（`page.js`）を差し込む。ページと拡張機能の間で通を運ぶ。

#### `debugger`

```text
This is the core of the extension. After the user allows it in the extension window, the AI in the user's session sends Chrome DevTools Protocol commands (open a page, click, type, take a screenshot, read the page, evaluate an expression in the page), and we run them through chrome.debugger. We attach to tabs while a connection the user has allowed is open, and detach when it ends. Separately, when the user clicks Connect or Sign in again for a service on their nd-factory page, we attach to that page only for a moment to read cookies, and pass on only those of that service (from a list bundled in the extension). Chrome shows its warning bar while attached. Commands arrive as data and run only through the Debugger API; the extension does not load or evaluate remote code in its own context. No other API offers this set of operations.
```

拡張機能の中心の働きである。利用者が窓で許した後に、AI の送る CDP の命令（ページを開く・クリック・入力・スクリーンショット・ページの読み取り・ページの中での式の評価）を `chrome.debugger` で動かす。タブにつなぐのは、利用者が許した接続が開いている間で、終われば外す。これとは別に、利用者が nd-factory のページでサービスの「接続する」か「再ログイン」を押したときは、そのページに一瞬だけつないで Cookie を読み、同梱の一覧にあるそのサービスの分だけを渡す。つないでいる間は Chrome が警告の帯を出す。命令はデータとして届き、Debugger API だけを通る。拡張機能自身の中では、外から来たコードを読み込まず、評価もしない。同じ操作をできる API はほかに無い。

#### `declarativeNetRequest`

```text
A safety guard. While connected, session rules keep the user's own tabs that show nd-factory out of the AI's control, and block nd-factory sites the user has not added. A session rule also adds one request header with the connection ID to requests from the operated tabs to nd-factory and its API, so that the server can refuse actions reserved for the user. Because the API runs under amazonaws.com, requests to other amazonaws.com hosts may also carry this header. The rules are removed when the connection ends. Apart from that header, we do not block or change requests to other sites, except that a page identifying itself as nd-factory by a response header is also blocked.
```

守りのために使う。つないでいる間だけ、本人が開いた nd-factory のタブを AI の操作の外に置き、本人が足していない nd-factory のサイトへの通信を止める。操作しているタブから nd-factory とその API への要求には、接続の ID のヘッダーを 1 つ足し、人に限る操作をサーバーが断れるようにする。API が `amazonaws.com` の下にあるので、`amazonaws.com` の下のほかのホストへの要求にも付くことがある。接続が終われば規則を外す。応答のヘッダーで nd-factory と分かるページも止める。このヘッダーのほかは、ほかのサイトへの通信を、止めも変えもしない。

#### `webNavigation`

```text
While connected, we use it to notice tabs opened from an operated tab and tabs that move to another page. We need this to apply the guard before the AI can operate the new page, and to stop operating a tab when the user opens nd-factory in it. We do not record the browsing history.
```

つないでいる間に、操作しているタブから開いたタブと、別のページへ移ったタブを知る。新しいページを AI が操作できるようになる前に守りを掛け、本人がそのタブで nd-factory を開いたら操作をやめるために要る。閲覧の履歴は記録しない。

#### ホストの権限

マニフェストの `host_permissions`（`https://*.amazonaws.com/*`）と `optional_host_permissions`（`https://*/*` と `http://localhost/*`）の理由である。

```text
The amazonaws.com host is where the nd-factory API runs (Amazon API Gateway; the subdomain differs per installation). We need it only to add the connection header described under declarativeNetRequest; no script is injected there and no data is read. The other hosts are optional, and never requested at install. nd-factory is self-hosted, so we cannot list its addresses in the manifest. When the user clicks "Use this nd-factory", we request access to that one origin only, through Chrome's permission prompt. http://localhost is for users who run nd-factory on their own PC.
```

`amazonaws.com` は、nd-factory の API が動く所（Amazon API Gateway。サブドメインは設置ごとに違う）である。`declarativeNetRequest` に書いた、接続の ID のヘッダーを足すためだけに要り、スクリプトは差し込まず、データも読まない。ほかのホストは、入れるときには求めない。nd-factory は誰でも自分の所に設置できるので、アドレスをマニフェストに並べられない。「この nd-factory を使う」を押したときに、その 1 つのオリジンだけを Chrome の許可の窓で求める。`http://localhost` は、自分の PC で nd-factory を動かす人のためである。

### Remote code

「No, I am not using remote code」を選ぶ。拡張機能のコードはすべて zip に入っている。離れた所から届く CDP の命令は、[Debugger API を通すものとして認められている](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements)。

### Data usage

集めるデータの種類は、すべてにチェックを入れる（Personally identifiable information・Health information・Financial and payment information・Authentication information・Personal communications・Location・Web history・User activity・Website content）。許した後は、AI が開いたページの中身を種類で分けずにセッションへ送るので、メールや銀行のページを開けば、どの種類も入りうるためである。

次の 3 つの誓約にも、すべてチェックを入れる。どれも [プライバシーの方針](../../nd-factory/browser-extension-privacy.md) と合う。

- 承認された用途のほかに、利用者のデータを第三者へ売らず、渡さない
- 拡張機能のただ 1 つの目的と関わりの無いことに、利用者のデータを使わず、渡さない
- 信用の判断や融資のために、利用者のデータを使わず、渡さない

### Privacy policy

`https://devbasex.github.io/nd-factory/browser-extension-privacy.html`

## Distribution

| 欄 | 選ぶ値 |
| --- | --- |
| 料金 | 無料（アプリ内の購入なし） |
| Visibility | Unlisted（限定公開） |
| Distribution | All regions |

## Test instructions

```text
Without an account:
1. Open any https:// site (for example https://example.com) and click the extension icon.
2. Click "Use this nd-factory" and accept Chrome's prompt. The window shows that the site has been added.

With the test account below (the full flow):
1. Open the nd-factory URL below and sign in.
2. Click the extension icon and choose "Use this nd-factory".
3. Open the conversation named "Store review" and send: "Open https://example.com in Chrome and tell me the heading."
4. Click "Connect", then "Allow all sites and connect" in the extension window.
5. The AI opens the page in a new tab and answers. Click the extension icon and choose "Disconnect" to end it.
```

下の段の URL と試験用のアカウントは、ダッシュボードにだけ入れ、リポジトリにも Issue にも書かない。用意できなければ、下の段を消して出す。
