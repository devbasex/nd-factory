# 拡張機能を Chrome ウェブストアに出す

[手元の Chrome の拡張機能](../nd-factory/detail/browser-extension.md) を、Chrome ウェブストアの限定公開で配るための手順である。ストアへの登録と初めの公開は [#2486](https://github.com/devbasex/nd-factory/issues/2486) で済み、フロントの案内は[公開したページ](https://chromewebstore.google.com/detail/nmgienknkjmfpngkbglgkjfkpjggdpfa)を示す。欄に入れる文と選ぶ値は [ストアの欄に入れる文](browser-extension-store/listing.md) にある。

ダッシュボードの欄とボタンの名前は、2026-12-25 に読んだ公式の文書の英語の名前である。登録の前に書いたので、本物のダッシュボードでは確かめていない。日本語で表示していると、同じ意味の名前で出る。

## AI が先に済ませる

1. `main` の最新で、変更の無い作業場所を用意し、`npm ci` を打つ。変更が残っていると、中身とバージョンが合わない
2. `npm run extension:pack` を打つ。最後の行に、できた zip の場所（`dist/store/nd-factory-chrome-<バージョン>.zip`）が出る。バージョンは [自動で決まり](../nd-factory/detail/browser-extension.md#バージョンと配布物)、手で上げない
3. 拡張機能の窓か文言が変わっていれば、`npm run extension:store-images` で図を作り直し、目で見てからコミットする
4. [欄に入れる文](browser-extension-store/listing.md) と [プライバシーの方針](../nd-factory/browser-extension-privacy.md) が、今の拡張機能の動きに合うかを読む。マニフェストの権限と理由の対応は、`apps/browser-extension/test/store.test.ts` が確かめる
5. プライバシーの方針の URL（`https://devbasex.github.io/nd-factory/browser-extension-privacy.html`）が、サインインせずに開けることを確かめる
6. 審査する人に渡す、試験用の nd-factory の URL とアカウントを用意するかを決める。用意するなら「Store review」という名前の会話を開いておく。値は人へ直に渡し、リポジトリと Issue に書かない
7. zip と図を、人が PC で選べる場所に置く

拡張機能の名前に「Chrome」が入っている。[ブランドの決まり](https://developer.chrome.com/docs/webstore/branding) は、Google の商標を許しなく名前に使わないよう求め、「for Google Chrome™」の形で触れることは認めている。名前を理由に断られたら、この形に変える。フロントは [名前でフォルダーを見分ける](../nd-factory/detail/browser-extension.md#フォルダーに書いて更新する) ので、前の名前のフォルダーも受けるように一緒に直す。

## 人が行う

PC の Chrome で、上から順に行う。

### 1. Google アカウントを用意する

| 項目 | 中身 |
| --- | --- |
| 行う場所 | [Google アカウントのセキュリティ](https://myaccount.google.com/security) |
| すること | 登録に使うアカウントを決めてログインし、「2 段階認証プロセス」を有効にする |
| 入れる値 | 公開専用に作ったアカウントが向く。登録した後は、メールアドレスを変えられない。審査の知らせが届くので、よく見るアドレスにする。アドレスは Issue に書かない |
| 終わりの見分け方 | 「2 段階認証プロセス」がオンと出る |

### 2. 開発者として登録する

| 項目 | 中身 |
| --- | --- |
| 行う場所 | [デベロッパー ダッシュボード](https://chrome.google.com/webstore/devconsole)。1 のアカウントでログインする |
| すること | 規約を読んで同意し、登録料を払う |
| 入れる値 | 支払いの方法。登録料は 1 回だけで、額は登録のページに出る |
| 終わりの見分け方 | 登録のページが消え、アイテムの一覧が出る |

### 3. 発行者の情報を入れる

| 項目 | 中身 |
| --- | --- |
| 行う場所 | ダッシュボードの左のメニューの「Account」 |
| すること | 発行者の名前と連絡先のメールを入れ、「Verify email」を押す。届いたメールのリンクを開く |
| 入れる値 | Publisher name は `devbasex`。連絡先のメールは、ストアのページに公開されてよいもの |
| 終わりの見分け方 | 連絡先のメールが確認済みになる |

### 4. zip を入れる

| 項目 | 中身 |
| --- | --- |
| 行う場所 | ダッシュボードのアイテムの一覧 |
| すること | 「Add new item」を押し、zip を選んで「Upload」を押す |
| 入れる値 | AI が用意した `nd-factory-chrome-<バージョン>.zip`。展開しない |
| 終わりの見分け方 | アイテムの編集のページが開き、名前とバージョンが出る |

### 5. 文と図を入れる

| 項目 | 中身 |
| --- | --- |
| 行う場所 | アイテムの左のメニューの「Store listing」「Privacy」「Distribution」「Test instructions」 |
| すること | [欄に入れる文](browser-extension-store/listing.md) を、同じ名前の欄へ上から順に貼る。「Store listing」では、上の言語の欄で日本語と英語を切り替え、それぞれの説明と図を入れる。ページごとに下書きを保存する |
| 入れる値 | 欄に入れる文のとおり。Visibility は「Unlisted」（限定公開）。試験用のアカウントを受け取っていれば、「Test instructions」にだけ入れる |
| 終わりの見分け方 | 「Submit for review」を押せるようになる。押せなければ、足りない欄の名前が出る |

### 6. 審査へ出す

| 項目 | 中身 |
| --- | --- |
| 行う場所 | アイテムの編集のページ |
| すること | プライバシーの方針と権限の理由をもう一度読み、「Submit for review」を押す。確認の窓でもう一度押す |
| 入れる値 | 審査の後に自動で公開するチェックは、入れたままにする。提出が、公開の承認を兼ねる |
| 終わりの見分け方 | アイテムの状態が「Pending review」（審査待ち）になる |

審査は多くが数日で、数週間かかることもある。通ると自動で公開され、ほかにすることは無い。

## 公開された後

サインインしていない Chrome で [ストアのページ](https://chromewebstore.google.com/detail/nmgienknkjmfpngkbglgkjfkpjggdpfa) を開き、入れられることを確かめる。アイテムの ID は、版を出し直しても変わらない。

断られたら、届いたメールの理由を読んで直し、zip を作り直して、下の手順で出し直す。

## 次の版を出す

1. [AI が先に済ませる](#ai-が先に済ませる) の 1〜4 を行う。ストアは、前より大きいバージョンだけを受ける。拡張機能が変わっていれば、`main` から作ったものは必ず大きくなる。変わっていなければ、出し直さない
2. 権限が増えていれば、[権限を足すときの決まり](../nd-factory/detail/browser-extension.md#ストアに出すときの権限) に沿うかを見て、「Privacy」に理由を足す
3. ダッシュボードのアイテムの「Package」で「Upload new package」を押し、新しい zip を選ぶ
4. 文か図が変わっていれば、その欄を直す
5. 「Submit for review」を押し、「Pending review」になることを確かめる。審査に通ると、使っている人の Chrome が自動で更新する
