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

| 知らせの段階 | 入る条件 | 繰り返し |
| --- | --- | --- |
| `attention`（注意） | 段階が注意 | しない（1 回） |
| `throttle`（抑制） | 段階が抑制 | 確認されるまで 3 時間ごと |
| `stop`（停止） | 段階が停止 | 確認されるまで 30 分ごと |
| `reserve_missing`（予備タンクが無い） | 予備タンクを作れない・満杯で止まった Docker を起こせなかった。段階より優先する | 確認されるまで 30 分ごと |

- 段階が上がれば、確認を消して、すぐ知らせ直す。下がっても知らせない
- 平常に戻っても、知らせは 1 時間残す（帯に「空きが戻りました」を出す）。平常のまま 1 時間たてば終わり、次に注意以上へ入れば新しく知らせる。これで、段階の境目で行き来しても同じ知らせを続けて出さない
- 確認は、その段階の繰り返しだけを止める

## サービスの側

| 足したもの | 中身 |
| --- | --- |
| ハートビートの要求 | `reserve_missing`（予備タンクが無い）・`offline_reason`（`user_stopped`・`sleep`・`shutdown`）・`storage_log`（届いていない推移の記録。1 回に 300 行まで）・`owner_wanted`（知らせの文の言語と PC の名前を求める）。どれも省けて、前の版の API は読み飛ばす |
| ハートビートの応答 | `storage_log_seen`（受けた。PC は送り終えた所を進める）・`storage_acknowledged`（利用者が確認した段階）・`owner`（言語と PC の名前） |
| マシンの行 | `reserve_missing`・`offline_reason`・`storage_alert`（段階・知らせた時刻・確認した時刻・平常に戻った時刻）・`storage_silence`（途絶えた時刻・知らせた時刻・つながり直した時刻・理由・確認した時刻）・`storage_watched`・`docker_settings_blocked`（[macOS の許可](#macos-の許可の案内) が無く、Docker Desktop の設定を読めない） |
| 見張りの行 `MACHINE#<マシン>` / `STORAGE_WATCH` | 知らせが注意以上の間だけ置き、索引 `purge-pending` に載せる。定期の処理が全体を走査せずに見張るマシンを引く |
| 記録の行 `MACHINE#<マシン>` / `STORAGE_LOG#<時刻>#<元>` | 追記だけ。元は `machine`（PC が送った推移と出来事）・`owner`（確認。だれが・人か委任か）・`server`（途絶えの理由が分かった）。90 日で消す（TTL） |
| 通知の種類 `storage` | 通知の行に、PC の名前・空き・見込み・内訳の上位 3 つを持つ。送る関数は、[通知のトグル](saas-admin.md#通知のトグル) が On の Web Push と Slack へ送り、通知先ごとの結果を行の `deliveries` に書く。プロジェクトを持たないので、「承認待ち・問い合わせ」に並べず、「まとめて受け取る」の時刻を待たない |
| 操作 `machine_storage_alerts.acknowledge` | 知らせと途絶えの知らせを確認する。持ち主本人のログインと、手元のマシンを許した `run` の委任から打てる。ほかの人のマシンは 404、確認するものが無ければ 409 `state_mismatch`、確認済みなら前の時刻を返す |

- **知らせの行は、ハートビートの書き込みと同じトランザクションで書く**。ハートビートは 1 分ごとに来るので、繰り返しの時刻はハートビートで判定する
- **連絡の途絶え**: 10 分ごとの定期の処理 `local-purge` が、見張りの行のマシンのうち、状態が `online` のまま 15 分ハートビートが無く、`offline_reason` が無く、知らせが注意以上のものに、途絶えの知らせを 1 回作る。同じ途絶えには 2 回作らない。利用者の停止・スリープ・シャットダウンを送ってきたマシンと、15 分より短い途絶えには作らない
- **つながり直した後**: 途絶えの間の推移の記録から理由を決める。段階が停止になった・予備タンクが無い行があれば `storage`、スリープの行があれば `sleep`、PC が送れずに測った行があれば `connection`、どれも無ければ `unknown`。`storage` に変わったときだけ「ストレージ不足で止まっていました」を新しく知らせる。理由は `server` の記録に残す
- 途絶えの知らせは、つながり直してから 24 時間で一覧の表示から外す

## PC の側

| ファイル | 受け持つこと |
| --- | --- |
| `storage-notices.ts` | 5 分ごとの計測のたびに、サービスと同じ決まりで知らせるかを決め、PC の OS の通知に出す。サーバーに届かなくても、通知先が無くても出す。利用者が PC を休ませている間に Docker が止まっているのは、異常として知らせない。状態は `storage/alert.json` に残す。通知の文は、最後に受けた利用者の言語と PC の名前で、サービスと同じ文（`storageNoticeText`）にする。まだ受けていなければ PC の名前（`hostname`）と日本語 |
| `os-notice.ts` | OS の通知を出す（下の表）。出せたか（`shown`・`terminal`・`unavailable`・`failed`）を推移の記録の出来事 `os_notice` に残す |
| `storage-log.ts` | 推移の記録のうち、サーバーに届かない間に測った空き（`offline` の印の付いた行）と出来事（段階の変わり目・片付け・OS の通知・スリープ）を読み、ハートビートの `storage_log` に載せる。送り終えた所（日付とバイトの位置）を `storage/log-sent.json` に覚え、`storage_log_seen` を受けてから進める |
| `power-watch.ts` | スリープとシャットダウンを先に知り、`offline_reason` を載せたハートビートを送り終えるまで待つ（下の表） |

- 計測・片付け・抑制・停止はサーバーなしで続く（[段階と動き](../disk-space.md#段階と動き)）。ハートビートが 3 分届かない間に測った行には `offline` の印を付ける
- 利用者が PC を休ませた・終了した（[止めた印](../pc-stop.md#止めた印)）ときは、常駐が `SIGTERM` で止まる前に `offline_reason: user_stopped` を送る。スリープ・シャットダウンの知らせを受けた後も同じく、5 秒まで送り終えるのを待つ

### PC の OS の通知

文はコマンドの文に埋めず、引数か base64 で渡す。外のライブラリは使わない。

| OS | 出し方 | 出せないとき |
| --- | --- | --- |
| macOS | `osascript` の `on run argv` で、題と本文を引数で渡して `display notification` | 通知を許可していなければ出ない。打てなければ `failed`、`osascript` が無ければ `unavailable` を記録に残す |
| Linux | `notify-send --app-name=nd-factory`（デスクトップの D-Bus のセッション） | `wall`。それも無ければ `unavailable` を記録だけに残す |
| WSL2 | `powershell.exe` で Windows のトースト（`Windows.UI.Notifications`。PowerShell のアプリの ID で出す）。文は base64 で渡す | Linux と同じ |

### スリープとシャットダウンを先に知る

| OS | 子のプロセス |
| --- | --- |
| macOS | `osascript -l JavaScript` で `NSWorkspaceWillSleepNotification`・`NSWorkspaceWillPowerOffNotification` を受ける |
| Linux | `systemd-inhibit --what=sleep:shutdown --mode=delay` の下で `gdbus monitor --system` が logind の `PrepareForSleep`・`PrepareForShutdown` を受ける。送り終えたら子を止めて錠を外し、30 秒後に起こし直す |
| WSL2 | `powershell.exe` で `Win32_PowerManagementEvent`（`EventType` 4）を受ける。シャットダウンは `SIGTERM` で知る |

- 起こしてから 10 秒より早く終わった子は、その PC では使えないとみて起こし直さない
- 受けられなくても、30 秒ごとの見回りの間が 5 分を超えたら、その間はスリープしていたとみて、出来事 `asleep` を推移の記録に残す。つながり直した後に、サービスが途絶えの理由を `sleep` に直す

## フロント

| 場所 | 出すもの |
| --- | --- |
| どのページでも本文の上の帯（`data-part="storage-banner"`） | 知らせのある自分の PC ごとに 1 行。PC の名前・空き・理由・見込み・利用者にできること 1 つ・「確認した」・「内訳を見る」（所有PC の動作環境）。注意と抑制は確認すると外れ、閉じられる。停止と予備タンクが無いは閉じられず、確認しても「確認済み」を付けて出し続ける。閉じた印は端末に残し、段階が上がれば出し直す。通知先が 1 つも無ければ、通知先の追加を勧める |
| 所有PC の動作環境（`data-part="machine-storage"`） | 段階・空きと全体・見込み・内訳の上位（種類の名前で。セッションの ID は出さない）・測った時刻・予備タンクが無いこと・利用者にできること |

- 利用者にできることは、段階と内訳の上位から 1 つ選ぶ（`storageActionOf`）。Docker が止まった → Docker を起こす、途絶え → PC の電源と通信と空きを確かめる、[macOS の許可](#macos-の許可の案内) を待っている → 許可の窓に答える、nd-factory の外がいちばん多い → 外を片付ける、セッションか nd-factory のものがある → 使い終わったセッションを消す、ほか → 使わない Docker のイメージとコンテナを片付ける
- e2e（`apps/web/e2e/storage-notices.spec.ts`）が、スマートフォン・タブレット・PC の幅で、帯の文・確認・閉じられないこと・所有PC の欄と、横にはみ出さないことを確かめる

## macOS の許可の案内

macOS は、nd ランタイムが Docker Desktop の設定を読むとき、利用者に許可を求める窓を PC に出す（[PC 本体のストレージを測る](storage-measurement.md)）。答えるまでは既定の置き場を測るので、気づけるように案内を出す。どのページにも出る帯には出さない。

| 経路 | 出し方 |
| --- | --- |
| 所有PC の一覧と動作環境・セッション一覧・会話のページ（`data-notice="permission"`） | ハートビートの `docker_settings_blocked` が真の間、出し続ける。偽を受けたら消す |
| Web Push・Slack | 通知の種類 `storage` の `docker_settings_blocked`。マシンの行の値が偽から真に変わったときだけ、通知の行を 1 つ作る |
| PC の OS の通知 | 偽から真に変わったときだけ出す。知らせたことは `storage/alert.json` に残す |

- **許可を待つ子プロセスは止めずに残し、利用者が答えたら続きを読む**。起き直さなくても、許可された次の見回りで正しい置き場を測れる。止めて読み直す案は、読み直すたびに許可の窓が出るおそれがあるので採らない。nd ランタイムが止まるときは、子プロセスも止める
- 断られた（`cat` が `Operation not permitted` で終わった）ときは、1 日おきと、起き直したときに読み直す。フロントの案内には、窓を閉じたか断った人のために、「フルディスクアクセス」をオンにした後で [`restart`](pc-stops.md#起こし直すrestart) を打つことも書く
- 設定を開くのは macOS の Docker Desktop だけにする。読めた・ファイルが無い・macOS でない・Docker Desktop でないときは偽を送る
- 登録のページ（R20）は、macOS のコマンドの上に、この窓が出ることと押すボタンを前もって出す
- 起き直した直後は、読み終えるまで許可の要否が分からない。その間は値を送らず、サービスも PC も前の値を保つ。起き直しや更新のたびに同じ待ちを知らせ直さないためである
- ストレージの段階とは別に扱い、繰り返しも「確認した」も持たない。許可しないまま使い続けてもよいためである
- 守られた場所を読まずにデータの置き場を決められるようになったら、この案内を外す

## 記録

| 経路 | 残すもの | 残す所 |
| --- | --- | --- |
| 帯・Web Push・Slack | 通知の行と、通知先ごとの送達の結果。確認した時刻と、だれが人か委任かで確認したか | テーブル `notices` の行の `deliveries`。確認はテーブル `local` の記録の行（`owner`） |
| PC の OS の通知 | 出せたか・出せなかったか | PC の推移の記録の出来事 `os_notice` と、それを送った記録の行（`machine`） |

ログには量・名前・時刻だけを書き、通知の文は書かない。定期の処理は、途絶えの知らせを作った数と、見た数だけをログに残す。
