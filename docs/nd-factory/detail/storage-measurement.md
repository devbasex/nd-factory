---
covers:
  - "apps/nd-runtime/src/storage.ts"
  - "apps/nd-runtime/src/storage-target.ts"
---

# PC 本体のストレージを測る

nd ランタイムは、Docker のデータを置いた PC 本体のファイルシステムの空きを 5 分ごとに測り、状態のディレクトリの `storage/` に推移の記録（日ごとの JSON Lines。30 日で消す）を残して、[ストレージの段階](../disk-space.md#段階と動き) を決める。AI は使わない。測る場所の選び方・見込み時間・段階の決まりは [PC のストレージの見張りと片付け](../disk-space.md) にある。

- 測るのは見回りのたびに 1 回まで・5 分ごとで、サーバーに届かない間も一時停止の間も続ける。Docker が応えないときは、前に決めた場所を測り続ける
- 内訳は、1 時間ごとと、5 分の間に 2 GB 以上減ったときに、次を残す。どれも Docker と OS が数えた量で、ファイルの中身は読まない
  | 名前 | 中身 | 測り方 |
  | --- | --- | --- |
  | `docker:<種類>` | PC の Docker のイメージ・コンテナ・ボリューム・ビルドキャッシュ | `docker system df` |
  | `nd:images`・`nd:containers`・`nd:volumes` | そのうち nd-factory のラベルがあるもの。イメージはほかと共有しない層の分だけ。ビルドキャッシュはラベルを持たないので分けない（nd ランタイムの組み立ての分は [組み立てのたびに消す](session-images.md#組み立てのビルドキャッシュを残さない)） | `docker system df --verbose` と、ラベルで絞った `docker image ls` |
  | `session:<ID>:work`・`session:<ID>:docker`・`session:<ID>:layer` | セッションごとの作業場所（`/work` のボリューム）・Docker のサイドカーのデータのボリューム・コンテナの書き込みの層（`/tmp` とホームの書き込みを含む）。止まっているセッションも起こさずに数える | `docker system df --verbose` |
  | `session:<ID>:tmp`・`session:<ID>:build_cache` | 動いているセッションの `/tmp` と、サイドカーのビルドキャッシュ。止まっているセッションは読まない | コンテナの中の `du -skx /tmp`（読めないファイルがあっても読めた分を残す）と、サイドカーの `docker system df` |
  | `outside` | nd-factory の外。PC 本体の使用量から、仮想ディスクのファイルの使用量を引いた残り。仮想ディスクの無い環境と読めないときは PC の Docker の合計を引く | 上の値から出す |
  `docker system df --verbose` を読めない（古い Docker で JSON に出せないなど）ときは、`docker:<種類>` と `outside` だけを残す
- セッション 1 つを削除すると空く大きさは、最後の内訳の `work`・`docker`・`layer` の和にする。`tmp` は `layer` に、`build_cache` は `docker` に入っているので足さない。[移動済みのセッションの接続](session-editor.md#移動済みのセッションの接続) の答えに使う
- フロントへ送る内訳は、大きい順の 5 件である。PC の Docker のビルドキャッシュ（`docker:Build Cache`）は、5 件に入らなければ最後の 1 件に替えて載せる。利用者の分には触れず自動で消し切れないので、量を見て利用者が消すかを決められるようにするためである
- **PC 本体の空きを NDF へ渡す**。測り直すたびに、動いているセッションのコンテナの、自分の分だけをマウントした共有ディレクトリ（`/nd-relay/<セッションの ID>/host-disk.json`）へ、空き（`free_bytes`）・測った時刻・測る場所の種類を書く。コンテナには作るときに環境変数 `NDF_HOST_DISK_FILE` でこのファイルを渡し、NDF はコンテナから見える空きとの少ない方で `worktree.disk.free_floor_gib` の下限を確かめる。最後に測ってから 15 分を過ぎたら消し、NDF はコンテナから見える空きだけで確かめる。書けなかったコンテナがあれば `host_disk_not_delivered` でログに残し、次に測り直したときにまた書く。この環境変数を持たない前に作ったコンテナでは、作り直すまで、NDF はコンテナから見える空きだけで確かめる
- 満杯で記録を書けない間は、行をメモリに持ち、書けたときにまとめて書く
- 起こし直した後も見込み時間を続けられるよう、直近の空きは推移の記録から読み直す。記録には量・名前・時刻だけを残し、ファイルの中身と秘密の値は残さない
- 段階の変わり目は `storage_stage_changed`（平常でない段階へは warn）、測れないときは `storage_unmeasured`、macOS の Docker Desktop で測った場所に `Docker.raw` が無いときは `storage_docker_disk_missing`（違うディスクを測っているかもしれない。見つかるまで 1 回だけ）、書けないときは `storage_history_write_failed` でログに残す
- 通知・記録の送り直し・フロント: [ストレージの通知](storage-notices.md#pc-の側)
- **測り始めてから 15 分を過ぎても測って記録し終えられなければ、測れていないとフロントに出す**。黙っていると、空きが減っても知らせと片付けが始まらないことに、持ち主が気づけない。ログには `storage_unmeasured`（`reason` は `timeout`）を、最後に測れた時刻（`last_measured_at`）と止まっている段階（`step`）を添えて 1 回だけ残し、測れたら `storage_measured` に途切れた長さ（`gap_ms`）を残して表示を消す。PC のスリープなどで計測の間が空いただけでは出さない。止まった計測を捨ててやり直すことはしない。止まった作業スレッドが増え、nd ランタイムのほかの読み書きまで止まるためである

## macOS の Docker.raw の場所

Docker Desktop の設定のファイル（`~/Library/Group Containers/group.com.docker/`）は開かない。開くと、macOS がほかのアプリのデータへの許可を、nd ランタイムが起き直すたびに利用者へ求めるためである。測るたびに、次の順で決める。

| 順 | 見るもの | 測る場所 |
| --- | --- | --- |
| 1 | 自分の利用者の `com.docker.virtualization` のプロセスの引数 `--disk` | その `Docker.raw` のあるディスク |
| 2 | 1 が無いとき、前に 1 で読めた場所（状態のディレクトリの `storage/docker-disk`） | 覚えた場所のあるディスク |
| 3 | どちらも無いとき | 既定の `~/Library/Containers/com.docker.docker/Data/vms/0/data/Docker.raw` のあるディスク |

- 引数は `/bin/ps -xww -o args=` で読む。ほかの利用者のプロセスは一覧に出ない。常駐サービスには言語の設定が無く、`ps` が日本語などを含むパスを別の表し方に替えるので、UTF-8 を指定する
- 一覧にはほかのプロセスの秘密が入りうる。`--disk` の `Docker.raw` のパスだけを取り出し、一覧も `ps` の失敗の中身も、ログとエラーに残さない
- パスには空白が入りうるので、`--disk` の後から、次の ` --` か行の終わりまでを値とする。`/` で始まり `/Docker.raw` で終わる値だけを使う
- `--disk` は Docker の公開の仕様ではない。版が上がって読めなくなっても、2 と 3 で測り続ける。実機で確かめていないことは [PC のストレージの見張りと片付け](../disk-space.md#確かめていないこと) にある

次の方法は採らない。

| 方法 | 採らない理由 |
| --- | --- |
| 既定の場所で決まらない PC だけ、設定のファイルを読む | 置き場を移した PC に、許可の窓が残る |
| `node` にフルディスクアクセスを与える | 空きを測るためだけに、PC の全ファイルを読める権限を渡すことになる。利用者の手作業も要る |
| `docker info` か `docker desktop` のコマンドで調べる | 出るのは仮想マシンの中の場所（`/var/lib/docker`）で、PC の側の置き場は分からない |
| `lsof` で、Docker のプロセスが開いているファイルを探す | 実機では、一覧に `Docker.raw` が出なかった |
