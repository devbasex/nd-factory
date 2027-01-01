---
covers:
  - "packages/contracts/src/storage-alerts.ts"
  - "apps/nd-runtime/src/os-notice.ts"
  - "apps/nd-runtime/src/power-watch.ts"
  - "apps/nd-runtime/src/storage-log.ts"
  - "apps/nd-runtime/src/storage-notices.ts"
---

# PC のストレージの通知

[PC のストレージの見張りと片付け](../disk-space.md) のうち、ひっ迫と連絡の途絶えを、フロントの帯・Web Push・Slack・PC の OS の通知で利用者に知らせる部分の作りを書く。測り方と段階は [PC 本体のストレージを測る](storage-measurement.md)、予備タンクは [予備タンクと Docker の復旧](storage-reserve.md) にある。

サービスの側の作り（`apps/api/src/modules/machines/storage-alerts.ts`）は [手元のマシンの守り](machine-security.md) の `covers:` が、帯と所有PC の欄（`apps/web/src/screens/local/storage-notice.ts`・`storage-banner.tsx`）は [手元の会話のページ](local-conversation.md) の `covers:` が受け持つ。中身はこの文書に書く。

## 知らせの決まり

PC とサービスは、同じ決まり（`packages/contracts/src/storage-alerts.ts`）で、いつ知らせるか・どの文で知らせるか・利用者にできることのどれを勧めるかを決める。どちらかだけが違う回数や違う文で出すことはない。

- 平常に戻っても、知らせは 1 時間残す（帯に「空きが戻りました」を出す）。平常のまま 1 時間たてば終わり、次に注意以上へ入れば新しく知らせる。これで、段階の境目で行き来しても同じ知らせを続けて出さない

### 知らせの文

題に何が起きたかと PC の名前を、本文の 1 文目にすることを、続けて、しないと止まること・空き・見込み・多く使っているものを書く。PC の持ち主だけに届くので、通知先の「詳しい内容を表示する」が入でも切でも同じ文にする。表は、セッションのデータが多いときの例である。することは、今の内訳から 1 つ選ぶ（`storageActionOf`）。

| 種類 | 題 | 本文の、空きまで |
| --- | --- | --- |
| `attention` | PC の空きが減っています: dev-mac（`Low storage: dev-mac`） | 使い終わったセッションを削除してください。放っておくと、新しい作業を始められなくなります。空き 18 GB。 |
| `throttle` | 空き不足で同時実行を半減: dev-mac（`Low storage, concurrency halved: dev-mac`） | 使い終わったセッションを削除してください。片付くまで、同時に進む作業は半分です。空き 9.0 GB。 |
| `stop` | 空き不足で新しい作業を停止: dev-mac（`Storage full, new work paused: dev-mac`） | 使い終わったセッションを削除してください。片付くまで、新しいセッションと再開が止まります。動いている作業は続きます。空き 3.0 GB。 |
| `reserve_missing` | 空き不足で起動できません: dev-mac（`Storage full, cannot start: dev-mac`） | 使い終わったセッションを削除してください。片付くまで、コンテナは起動しません。空き 1.0 GB。 |
| `silent` | PC と連絡が取れません: dev-mac（`PC unreachable: dev-mac`） | PC の電源と通信と、ディスクの空きを確認してください。つながるまで、作業の様子が分かりません。最後の空きは 3.0 GB でした。 |
| `was_full` | 空き不足で止まっていました: dev-mac（`Storage was full: dev-mac`） | 使い終わったセッションを削除してください。片付けないと、また止まります。空き 4.0 GB。 |
| `docker_stopped` | Docker が止まっています: dev-mac（`Docker is stopped: dev-mac`） | Docker を起動してください。起動するまで、セッションは動きません。 |

- 長さの数え方と上限は、[依頼の通知](decisions.md#通知先)と同じにする。PC の名前は半角 16 文字で切り、題の最後に置く。切れても、何が起きたかが残る。本文が上限を超えると、終わりに書く残りの数から切れる
- 内訳の全部を見る場所は書かない。ほかの文だけで上限に近く、切れた置き場では開けないためである。置き場は [所有PC の動作環境](#フロント) に出す

## サービスの側

| 足したもの | 中身 |
| --- | --- |
| ハートビートの要求 | `reserve_missing`（予備タンクが無い）・`offline_reason`（`user_stopped`・`sleep`・`shutdown`）・`storage_log`（届いていない推移の記録。1 回に 300 行まで）・`owner_wanted`（知らせの文の言語と PC の名前を求める）・`storage_top_remaining`（内訳の上位に入れなかった残りの数。切っていなければ 0。`storage` は知らない項目を断る形なので、中に足すと前の版の API がハートビートごと断る。そのため外に置き、API がマシンの行の `storage` の `top_remaining` に入れる）。どれも省けて、前の版の API は読み飛ばす |
| ハートビートの応答 | `storage_log_seen`（受けた。PC は送り終えた所を進める）・`storage_acknowledged`（利用者が確認した段階）・`owner`（言語と PC の名前） |
| マシンの行 | `reserve_missing`・`offline_reason`・`storage_alert`（段階・知らせた時刻・確認した時刻・平常に戻った時刻）・`storage_silence`（途絶えた時刻・知らせた時刻・つながり直した時刻・理由・確認した時刻）・`storage_watched` |
| 見張りの行 `MACHINE#<マシン>` / `STORAGE_WATCH` | 知らせが注意以上の間だけ置き、索引 `purge-pending` に載せる。定期の処理が全体を走査せずに見張るマシンを引く |
| 記録の行 `MACHINE#<マシン>` / `STORAGE_LOG#<時刻>#<元>` | 追記だけ。元は `machine`（PC が送った推移と出来事）・`owner`（確認。だれが・人か委任か）・`server`（途絶えの理由が分かった）。90 日で消す（TTL） |
| 通知の種類 `storage` | 通知の行に、PC の名前・空き・見込み・内訳の上位 3 つと、載せない残りの数（報告で切った数と、通知で切った数の和）を持つ。残りの数の無い報告からは、残りの数を持たせず、文にも出さない。送る関数は、[通知のトグル](saas-admin.md#通知のトグル) が On の Web Push と Slack へ送り、通知先ごとの結果を行の `deliveries` に書く。プロジェクトを持たないので、「承認待ち・問い合わせ」に並べず、「まとめて受け取る」の時刻を待たない |
| 操作 `machine_storage_alerts.acknowledge` | 知らせと途絶えの知らせを確認する。持ち主本人のログインと、手元のマシンを許した `run` の委任から打てる。ほかの人のマシンは 404、確認するものが無ければ 409 `state_mismatch`、確認済みなら前の時刻を返す |

- **知らせの行は、ハートビートの書き込みと同じトランザクションで書く**。ハートビートは 1 分ごとに来るので、繰り返しの時刻はハートビートで判定する
- **連絡の途絶え**: 10 分ごとの定期の処理 `local-purge` が、見張りの行のマシンのうち、状態が `online` のまま 15 分ハートビートが無く、`offline_reason` が無く、知らせが注意以上のものに、途絶えの知らせを 1 回作る。同じ途絶えには 2 回作らない。利用者の停止・スリープ・シャットダウンを送ってきたマシンと、15 分より短い途絶えには作らない
- **つながり直した後**: 途絶えの間の推移の記録から理由を決める。段階が停止になった・予備タンクが無い行があれば `storage`、スリープの行があれば `sleep`、PC が送れずに測った行があれば `connection`、どれも無ければ `unknown`。`storage` に変わったときだけ「ストレージ不足で止まっていました」を新しく知らせる。理由は `server` の記録に残す
- 途絶えの知らせは、つながり直してから 24 時間で一覧の表示から外す
- **知らせの種類 `docker_settings_blocked`（macOS の許可の案内）は、読むためだけに残す**。前の版が書いた通知と記録の行があり、前の版の nd ランタイムは今も `storage_log` の出来事 `os_notice` に載せて送るので、種類を消すと、行の読み取りとハートビートが失敗する。この種類の通知の行は送らず、出来事は記録に残すだけにする。同じ名前のハートビートの項目は読み飛ばす。今の nd ランタイムは許可を求めない（[macOS の Docker.raw の場所](storage-measurement.md#macos-の-dockerraw-の場所)）

## PC の側

| ファイル | 受け持つこと |
| --- | --- |
| `storage-notices.ts` | 5 分ごとの計測のたびに、サービスと同じ決まりで知らせるかを決め、PC の OS の通知に出す。サーバーに届かなくても、通知先が無くても出す。利用者が PC を休ませている間に Docker が止まっているのは、異常として知らせない。状態は `storage/alert.json` に残す。通知の文は、最後に受けた利用者の言語と PC の名前で、サービスと同じ文（`storageNoticeText`）にする。まだ受けていなければ PC の名前（`hostname`）と日本語 |
| `os-notice.ts` | OS の通知を出す（下の表）。出せたか（`shown`・`terminal`・`unavailable`・`failed`）を推移の記録の出来事 `os_notice` に残す |
| `storage-log.ts` | 推移の記録のうち、サーバーに届かない間に測った空き（`offline` の印の付いた行）と出来事（段階の変わり目・片付け・OS の通知・スリープ）を読み、ハートビートの `storage_log` に載せる。送り終えた所（日付とバイトの位置）を `storage/log-sent.json` に覚え、`storage_log_seen` を受けてから進める |
| `power-watch.ts` | スリープとシャットダウンを先に知り、`offline_reason` を載せたハートビートを送り終えるまで待つ |

- 計測・片付け・抑制・停止はサーバーなしで続く（[段階と動き](../disk-space.md#段階と動き)）。ハートビートが 3 分届かない間に測った行には `offline` の印を付ける

### PC の OS の通知

文はコマンドの文に埋めず、引数か base64 で渡す。外のライブラリは使わない。

| OS | 出し方 | 出せないとき |
| --- | --- | --- |
| macOS | `osascript` の `on run argv` で、題と本文を引数で渡して `display notification` | 通知を許可していなければ出ない。打てなければ `failed`、`osascript` が無ければ `unavailable` を記録に残す |
| Linux | `notify-send --app-name=nd-factory`（デスクトップの D-Bus のセッション） | `wall`。それも無ければ `unavailable` を記録だけに残す |
| WSL2 | `powershell.exe` で Windows のトースト（`Windows.UI.Notifications`。PowerShell のアプリの ID で出す）。文は base64 で渡す | Linux と同じ |

### スリープとシャットダウンを先に知る

知らせは、OS ごとに決まった子のプロセスを起こして受ける（呼び出し方は `power-watch.ts`）。WSL2 ではシャットダウンの知らせを受けられないので、`SIGTERM` で知る。

- 起こしてから 10 秒より早く終わった子は、その PC では使えないとみて起こし直さない
- 受けられなくても、30 秒ごとの見回りの間が 5 分を超えたら、その間はスリープしていたとみて、出来事 `asleep` を推移の記録に残す。つながり直した後に、サービスが途絶えの理由を `sleep` に直す

## フロント

| 場所 | 出すもの |
| --- | --- |
| どのページでも本文の上の帯（`data-part="storage-banner"`） | 知らせのある自分の PC ごとに 1 行。PC の名前・空き・理由・見込み・利用者にできること 1 つ・「確認した」・「内訳を見る」（所有PC の動作環境）。注意と抑制は確認すると外れ、閉じられる。停止と予備タンクが無いは閉じられず、確認しても「確認済み」を付けて出し続ける。閉じた印は端末に残し、段階が上がれば出し直す。通知先が 1 つも無ければ、通知先の追加を勧める |
| 所有PC の動作環境（`data-part="machine-storage"`） | 段階・空きと全体・見込み・内訳の上位（種類の名前で。セッションの ID と検証環境の名前は出さない。検証環境は「検証環境のデータ」と「検証環境のイメージとキャッシュなど」に分ける。[PC](../mock/issue-3702-storage.webp)・[スマートフォン](../mock/issue-3702-storage-phone.webp)）・上位に出していない残りの数と全部を見る場所（[PC](../manual/images/pc-storage-remaining.webp)・[スマートフォン](../manual/images/pc-storage-remaining-phone.webp)）・測った時刻・予備タンクが無いこと・利用者にできること |

- 単体テスト（`apps/web/test/storage-banner.test.tsx`）が、帯の文・確認・閉じられないこと・所有PC の欄を確かめる。e2e（`apps/web/e2e/storage-notices.spec.ts`）が、停止の帯と所有PC の欄が、スマートフォンと PC の幅で横にはみ出さないことと、押せる大きさを確かめる

## 記録

| 経路 | 残すもの | 残す所 |
| --- | --- | --- |
| 帯・Web Push・Slack | 通知の行と、通知先ごとの送達の結果。確認した時刻と、だれが人か委任かで確認したか | テーブル `notices` の行の `deliveries`。確認はテーブル `local` の記録の行（`owner`） |
| PC の OS の通知 | 出せたか・出せなかったか | PC の推移の記録の出来事 `os_notice` と、それを送った記録の行（`machine`） |

ログには量・名前・時刻だけを書き、通知の文は書かない。定期の処理は、途絶えの知らせを作った数と、見た数だけをログに残す。
