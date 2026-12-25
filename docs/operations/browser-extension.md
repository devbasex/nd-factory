# 手元の Chrome の拡張機能を入れる

[手元の Chrome](../nd-factory/local-browser.md) の拡張機能「nd-factory Chrome 接続」を、PC の Chrome に入れて登録する手順である。Chrome ウェブストアで配るまでは、このリポジトリから作ってフォルダのまま読み込む。入れた後は、会話から [つなぐ](#会話からつなぐ) ことができる。

## 前提

- Chrome 128 以降
- git と、`.node-version` の版の Node.js
- フィーチャートグル `local_browser` が On（既定は On。SaaS オーナーが [SaaS 管理ページ](../nd-factory/detail/saas-admin.md) で Off にできる）。Off の間は、設定に「PC の Chrome」が出ない

## 入れて登録する

1. PC でリポジトリを取得し、根で `npm ci` と `npm run build -w apps/browser-extension` を打つ
2. Chrome で `chrome://extensions` を開き、「デベロッパー モード」をオンにする
3. 「パッケージ化されていない拡張機能を読み込む」を押し、`apps/browser-extension/dist` を選ぶ
4. nd-factory の設定の「アカウント」の「PC の Chrome」を開き、拡張機能のアイコンから「この nd-factory を使う」を選ぶ。Chrome の許可の窓で許す
5. 「この Chrome を登録」を押す。一覧に「この Chrome」の印の付いた行が出れば済み

## 会話からつなぐ

1. PC の Chrome で会話を開き、「Chrome で https://staging.example.com を開いて確認して」のように頼む
2. 会話の末尾に出るカードで、目的と、「詳細」のサイトを確かめて「接続」を押す。登録していなければ、このときに登録される
3. 拡張機能のウィンドウで、サイトを確かめて許可する。前に許可したサイトだけなら、ウィンドウは出ない
4. 会話の上に「AI が Chrome を操作できます」と出れば済み。途中で切れたら、数秒だけ出るトーストの「再接続」を 1 回押すと戻る。消えた後は、AI にもう一度頼む

## 更新する・外す

- 更新: `git pull` の後に 1 のコマンドをもう一度打ち、`chrome://extensions` の拡張機能の「更新」を押す。鍵は変わらないので、登録し直さなくてよい
- 外す: 設定の「PC の Chrome」で削除し、`chrome://extensions` で拡張機能を削除する。入れ直すと鍵が替わるので、もう一度登録する

## 接続を切る

つないでいる間は、操作しているタブが「nd-factory」のグループに入り、拡張機能のアイコンに「AI」と出る。次のどれでも、すぐに切れる。開いていたタブは残る。

- 拡張機能のアイコンを押し、「切断」を押す
- Chrome が出す帯の「キャンセル」を押す
- 会話の上の帯の「切断」を押す
- 接続を求めた nd-factory のページを閉じるか、読み込み直す

前に許可したサイトを忘れさせるには、`chrome://extensions` の拡張機能の「詳細」で、nd-factory のサイトの許可を外す。もう一度使うときは、アイコンから足し直す。
