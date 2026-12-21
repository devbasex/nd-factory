---
covers:
  - "apps/nd-runtime/src/storage-reserve.ts"
  - "apps/nd-runtime/src/storage-recovery.ts"
---

# PC の予備タンクと Docker の復旧

[PC のストレージの見張りと片付け](../disk-space.md) のうち、予備タンクと、満杯で Docker が止まったときの復旧を、nd ランタイムがどう作るかを書く。測り方と段階・判断の要らない片付けは [手元のマシンと nd ランタイム](machines.md#pc-本体のストレージを測る) にある。

nd ランタイムは、測るファイルシステムの上に 5 GB の [予備タンク](../disk-space.md#予備タンク) を置き、使用量（`blocks × 512`）で確かめるまで通常のコンテナを起こさない。満杯で Docker が止まったときだけ予備タンクを消して Docker を起こす。どれもサーバーと AI に頼らない。

- **置き場**: 状態のディレクトリの `storage/nd-reserve.bin`。測るファイルシステムと `stat` の `dev` が違えば、Docker のデータの置き場の隣か中の書ける所。置いた場所は `storage/reserve.json` に覚え、Docker が応えない間も見つけられるようにする。どこにも書けなければ作らず、ログに `storage_reserve_not_created`（`unplaceable`）を残す
- **作り方**: 圧縮も重複の排除もできない中身（秘密でも ID でもないので乱数の生成器でなく、AES-CTR の鍵の流れ）を 16 MiB ずつ書いて `fsync` し、書き終えてから名前を替える。使用量が大きさに届かなければ（スパースファイルなど）消して `unverified` とし、作れたとしない
- **作る条件**: 作った後の空きが停止の下限より 5 GB 以上多く残るとき。足りなければ判断の要らない片付けを 3 回まで行い、それでも足りなければログに `storage_reserve_short`（足りない量）を残して、1 分ごとに測り直す
- **判定**: 「通常のコンテナを動かしてよいか」は、予備タンクを使用量で確かめた後だけ真になる。nd ランタイムがコンテナを起こす `docker` の引数（`run`・`start`・`restart`・`unpause` と `container` の形）は、セッションのコンテナ・収集コンテナ・ログイン・設定を読む一時のコンテナのどの実行器でもこの判定を通り、偽の間は打たない。始める・再開する指示は、イメージを用意する前に `storage_reserving` で断る。片付け（イメージの削除など）と読み取り・`docker exec` は通す
- **今動いているコンテナ**: 判定は起こす入口に掛け、すでに動いているコンテナは止めない。満杯で Docker が止まったときは、すべてのコンテナが止まっているので、起こす入口を閉じれば足りる
- **ハートビートの Docker の状態**: Docker は動いているが予備タンクを確かめる前は `storage_reserving`、満杯で止まった Docker を起こせずに止めたら `docker_not_restarted` を送る。フロントは新しいセッションでそのマシンを選べなくし、理由を出す。API は `ready` でないマシンへの新しいセッションを断る
- **収集コンテナ**: 再起動の設定を持たせない（`--restart no`）。前の版が付けた `unless-stopped` は、Docker が動いている見回りのたびに `docker update --restart no` で外し、止まっていれば判定を通してから起こす。[PC を休ませている](../pc-stop.md#止めた印) 間は起こさない
- **Docker が止まったとき**: 1 分ごとに `docker info` を打ち、3 回続けて応えず、Docker Desktop のアプリのプロセス（macOS と Linux は `com.docker.backend`、WSL2 は `Docker Desktop`）が残り、PC 本体の空きが予備タンクより少なく、予備タンクを確かめてあり、利用者が PC を休ませていないときだけ、予備タンクを消す。`docker desktop restart`（無ければ macOS は `open -a Docker`、WSL2 は `Docker Desktop.exe`、Linux は `systemctl --user restart docker-desktop`）で起こし、10 秒ごとに 5 分まで応えるのを待つ。3 回で応えなければ `docker_not_restarted` にし、利用者が Docker を起こすまで繰り返さない。Linux の Docker Engine とほか（OrbStack など）は起こさず、同じく `docker_not_restarted` にする
- **起きた後**: 判断の要らない片付け（今は前の版のイメージの削除）を今の nd ランタイムが行い（[nd ランタイムのコンテナ](../runtime-split.md) が入れば、そちらへ移す）、測り直して予備タンクを作り直す。作り直せたことを使用量で確かめてから、通常のコンテナを許す
- **知らせへの受け渡し**: 予備タンクを作れずに諦めたか、満杯で止まった Docker を起こせなかった間は「予備タンクが無い」とみなし、ハートビートの `reserve_missing` と PC の OS の通知に渡す。起動の直後のまだ確かめている間は含めない。Docker が止まっていて nd-factory が起こさない（利用者が終えた・空きのある停止）ことも渡し、知らせの「Docker を起こす」に使う（[PC のストレージの通知](storage-notices.md)）
- 段の移り変わりはログの `storage_reserve_phase`（`reserving`・`ready`・`recovering`・`docker_stopped`・`docker_not_restarted`）に残す
- **まだ無いもの**: 止まる前に動いていたセッションを PC だけで再開する口（今はログに `storage_sessions_not_resumed` で数だけを残し、利用者がフロントから再開する）・Linux の Docker Engine のボリューム `nd-reserve` への置き場・Time Machine のスナップショットを減らすこと・判断の要らない片付けのうちビルドキャッシュとテスト用コンテナ（[作る順](../disk-space.md#作る順) の 2）
