---
covers:
  - "apps/nd-runtime/src/session-containers.ts"
  - "apps/nd-runtime/src/session-manager.ts"
  - "apps/nd-runtime/src/session-manager/**"
  - "apps/nd-runtime/src/docker-operations/session-*.ts"
  - "packages/contracts/src/runtime-channel/session-containers.ts"
  - "apps/nd-runtime/src/session-secrets.ts"
  - "apps/nd-runtime/src/session-shell.ts"
  - "apps/nd-runtime/src/session-cloud-tokens.ts"
  - "apps/nd-runtime/src/session-generations.ts"
  - "apps/nd-runtime/src/sidecar-ids.ts"
  - "apps/api/src/modules/local/containers.ts"
  - "apps/api/src/modules/local/context-extensions.ts"
  - "apps/api/src/modules/local/missions.ts"
  - "apps/nd-runtime/src/context-extensions.ts"
  - "apps/api/src/modules/local/project-sessions.ts"
  - "apps/api/src/modules/local/session-carries.ts"
  - "apps/api/src/modules/local/session-deletions.ts"
  - "apps/api/src/modules/local/session-moves.ts"
  - "apps/api/src/modules/local/session-names.ts"
  - "apps/api/src/modules/local/session-secrets.ts"
  - "apps/api/src/modules/local/session-clouds.ts"
  - "apps/api/src/modules/local/cloud-tokens.ts"
  - "apps/api/src/modules/local/mission-tokens.ts"
  - "apps/api/src/modules/local/connector-proofs.ts"
  - "apps/api/src/modules/local/session-givable.ts"
  - "apps/api/src/modules/local/consultations.ts"
  - "apps/api/src/modules/local/consultation-diffs.ts"
  - "apps/nd-runtime/src/consultation-diffs.ts"
  - "apps/web/src/screens/shared/theme-talk.ts"
  - "apps/nd-runtime/src/session-sender.ts"
---
# セッションのコンテナ

フロントの「新しいセッション」1 つに、nd ランタイムがコンテナを 1 つ作る。流れは [セッションを始めてから指示するまで](web-screens.md#セッションを始めてから指示するまで) にある。中で Claude Code・`ndf supervisor`・`ndf run` を動かす。ここの操作は、利用者が作った開発コンテナには触れない。ndf-home の相談が、ふつうのセッションと違う所は [相談のコンテナ](work-repository.md#相談のコンテナ) にある。

```mermaid
flowchart LR
  subgraph PC["利用者のマシン"]
    N["nd ランタイム<br/>登録の token・端末キー"]
    subgraph S1["セッション 1"]
      C1["セッションのコンテナ<br/>Claude Code・NDF・gh・git・tmux"] --- K1["Docker のサイドカー<br/>要るセッションだけ"]
    end
    C2["セッション 2 のコンテナ"]
    A[("認証ボリューム<br/>マシンに 1 つ")]
  end
  N -->|docker の CLI| S1
  N --> C2
  A --- C1
  A --- C2
```

イメージは [セッションのイメージ](session-images.md)、中の Claude に渡す ID・設定・案内と `nd-doc`・`nd-approvals` は [セッションの中の Claude に渡すもの](session-claude.md)、会話の端末は [セッションの端末](session-terminal.md)、`ndf run` の進み具合は [セッションのキュー](session-queues.md)、常駐と登録と、全体で決めたことは [手元のマシンと nd ランタイム](machines.md) にある。

## モジュールの構成

| まとまり | 場所 | 責務 |
| --- | --- | --- |
| セッションのコンテナ | `src/session-containers.ts`・`src/session-manager.ts`・`src/session-manager/`・`src/session-image.ts`・`src/project-image.ts`・`session/`・`modules/local/containers.ts` | コンテナを作り、止め、起こし直し、消す。nd ランタイムの側の分け方は [セッションの管理の分け方](#セッションの管理の分け方) にある。`session/` はイメージの定義と、コンテナの中の手順。`modules/local/consultations.ts` は [相談](work-repository.md#相談のコンテナ) だけの決まりを、`modules/local/consultation-diffs.ts` と `src/consultation-diffs.ts` は相談の [書く前の差分](work-repository.md#書く前の差分) の受け取りと送りを、フロントの `screens/shared/theme-talk.ts` はテーマの相談かの見分けを持つ |
| 削除のときに DB から消すもの | `modules/local/session-deletions.ts` | nd ランタイムが削除を終えたと知らせたときに、コンテナの行と同じトランザクションで消す行（キュー・ndf設定の値・引継ぎ文書の写しなど）と、その前に消す [実行の会話](session-queues.md#実行の会話の履歴)・受け入れテストの結果・相談の会話 |
| ミッションの証明の決まり | `modules/local/missions.ts` | [ミッションの証明](../mission-freedom.md#受ける側でできていること) で呼ぶ操作のうち、要素ごとに断るものと、送る文に付ける送り元の印。印は、手元の Chrome のつないだタブから送る文にも付ける |
| バトラー | `src/session-manager/standby.ts`・`session/session.sh` | [バトラーを常駐させる](#バトラーを常駐させる) |
| セッションの名前 | `modules/local/session-names.ts`・`modules/local/containers.ts` | 名前を決めずに始めたときの名前と、名前の無い前からのセッションへ一度だけ付ける名前（決め方は [名前と短いセッション ID](local-conversation.md#名前と短いセッション-id)） |
| 別の PC で再開するときの行 | `modules/local/session-moves.ts`・`modules/local/containers.ts` | 移す準備・取りやめ・失敗・起こしてよいかの確かめで、元の PC と移す先の行をそろえて書き換える（[2 台で動かさない守り](../session-move.md#2-台で動かさない守り)） |
| 再開用のコピー | `modules/local/session-carries.ts`・`modules/local/containers.ts` | コピーの [受け渡し](../session-move.md#コピーの受け渡し) と、[消す時](../session-move.md#置き場と消える時)。[PC ごとの切り替え](machines.md#読み出し) を切ったときの消去と、定期ジョブの仕事もここに持つ |
| 会話の量の上限の延長 | `modules/local/context-extensions.ts`・`src/context-extensions.ts`・`src/run/areas/context-extensions.ts` | API は、切り替えの待ちをコンテナの行に最新の 1 つだけ持ち、持ち主の答えと NDF の結果を受け渡す。nd ランタイムは、コンテナの NDF の待ちを見つけて送り、答えを渡す（[渡す値の形](../context-extension.md#渡す値の形)） |
| 最初の文 | `modules/local/containers.ts` | 始めるときに添えた [最初の文](api.md#最初の文) をコンテナの行に残し、会話ができたら 1 回だけ送ること |
| セッションのシークレット | `src/session-secrets.ts`・`modules/local/session-secrets.ts` | 渡す値の受け渡し（[ミッションのセッション](secrets.md#ミッションのセッションへ渡す) には、本人のアカウントの全部）と伏せ字。[無くした・壊れた PC の切り離し](pc-stops.md#無くした壊れた-pc-の切り離し) で替える値の名前もここで集める。決まりは [シークレットの管理](secrets.md#コンテナへの展開) にある |
| ミッションの証明 | `modules/local/mission-tokens.ts`・`src/session-mission-tokens.ts` | 証明の [発行](../mission-freedom.md#証明の発行) と、示された証明の行の読み出し。nd ランタイムの [受け取りと差し替え](mission-tokens.md) |
| コネクタの証明 | `modules/local/connector-proofs.ts` | 証明の発行と、呼び出しごとの確かめ（[コネクタの証明](../connectors.md#コネクタの証明)） |
| 外から打つコマンドの環境 | `src/session-shell.ts` | nd ランタイムがコンテナの外から打つ `ndf` に、会話の Bash と同じシークレットと `PATH` を渡し、失敗の出力からは渡した値を伏せる。本体が直に打つときも、nd ランタイムのコンテナが [Docker の決めた操作](../runtime-split.md#docker-の決めた操作) で頼むときも、同じ実装を通す。経路によって環境や伏せ方が変わらないようにするためである。決まりは [コンテナの中の置き場と読み込み](secrets.md#コンテナの中の置き場と読み込み) にある |

### セッションの管理の分け方

コンテナを作る・止める・消す手順は、変わる理由ごとに `src/session-manager/` のファイルへ分け、`src/session-manager.ts` の `createSessionManager` が 1 つに組み立てる。呼び手が使うのは、この組み立てたものだけである。1 つの手順を直すときに、ほかの手順を読まずに済ませるためである。

| 受け持つこと | 場所（`src/session-manager/`） |
| --- | --- |
| `docker` の呼び出しに共通する守り | `host.ts` |
| 指示の受け取りと順番 | `instructions.ts`・`queue.ts` |
| 始める・再開する | `start.ts`（順番を決める）・`preparation.ts`・`container.ts`・`sidecar.ts`・`materials.ts`・`missions.ts` |
| 止める・削除する | `stop.ts`・`remove.ts` |
| [イメージ](session-images.md) の用意と片付け | `images.ts`・`project-images.ts`・`image-upkeep.ts` |
| シークレットと証明を渡す | `secrets.ts`・`tokens.ts` |
| 動いているコンテナの中身を今のものに替える | `container-files.ts`・`container-tools.ts`・`hooks.ts`・`placed-lists.ts`・`placed-projects.ts` |
| 動いているセッションの様子と、常駐するもの | `running.ts`・`standby.ts`・`collector.ts` |
| 相談の差分と受け渡し・一時のコンテナの引数 | `consultations.ts`・`one-off-args.ts` |

- **`docker` に共通する守りは `host.ts` に置く**。自分のラベルの付いたものかの確かめ、コンテナを作る引数の検査、呼び出しの失敗の種類への直し方である。コンテナを作るときは、必ずこの引数の検査を通す。標準入力で中身を渡す `docker exec` は、結果の扱いが手順ごとに違うので、それぞれの部品が直接打つ
- **決めた操作を直に呼ぶ手段も `host.ts` が渡す**（`operate`）。どの手順からも、`docker` の呼び出しと同じ所から使えるようにするためである
- **部品どうしは、`createSessionManager` が引数で渡す**。どの手順が何に頼るかを、組み立ての 1 か所で読めるようにするためである
- **名前・ラベル・待ちの上限と、`SessionManager` の型は `src/session-containers.ts` に置く**。どの手順からも読むので、このファイルからは手順を読み込まず、読み込みが循環しないようにする

### セッションのコンテナの決めた操作

コンテナの組み立ての判断を nd ランタイムのコンテナへ移せるように、上の手順が打つ `docker` を、[Docker の決めた操作](../runtime-split.md#docker-の決めた操作) として名前と型の決まった形で持つ。形は `packages/contracts/src/runtime-channel/session-containers.ts`、実装は `src/docker-operations/session-*.ts` にある。**まだどの手順も呼ばない**。上の手順は `docker` を直に打つ。操作の守りを、動いているセッションの組み立ての置き換えと分けて確かめ、不具合のときに置き換えだけを戻せるようにするためである。操作を足したので [取り決めの版](../runtime-split.md#片方だけが古いとき) は 4 で、本体は版 3 のコンテナの部分も受ける。

| 操作 | 本体が決めること |
| --- | --- |
| `session_container_create`・`sidecar_create` | イメージ・マウント・権限・ラベル・環境変数。マウントするボリュームが自分のものかを確かめ、無ければ作業場所と中のイメージのボリュームを作る |
| `session_part_start`・`session_part_stop`・`session_part_remove` | 相手をラベルで確かめ、コンテナの ID で打つ |
| `sidecar_settings_place`・`sidecar_memory_fit` | サイドカーの設定の中身と置き場、[メモリの上限](#サイドカーのメモリの上限) の値 |
| `exchange_volume_create`・`session_volume_remove` | ボリュームの名前とラベル。ほかの登録のものは消さない |
| `one_off_run` | 一時のコンテナの仕事ごとの、マウント・利用者・ネットワークと `session.sh` の手順。仕事の一覧は形のファイルの `oneOffTask` にある |
| `session_image_pull`・`sidecar_image_pull`・`session_image_build`・`project_image_find`・`project_image_build`・`project_image_finish`・`project_image_remove` | 取る元・組み立ての引数・イメージの名前（`nd-session-base`・`nd-session`・`nd-project`） |
| `session_file_place`・`session_bundle_place`・`session_documents_place`・`session_clis_update` | ファイルのパスと持ち主、管理者で打つ手順。`session_bundle_place` は中身も本体が持つ |
| `session_secrets_place`・`session_secrets_give`・`session_cloud_tokens_place`・`session_cloud_tokens_remove`・`session_mission_token_prepare`・`session_mission_token_remove` | 値そのもの。本体が受け取って標準入力で置く |

- **作る・始める操作は、[通常のコンテナを動かしてよいかの判定](../disk-space.md) を通す**。動かせない間は、ボリュームも作らずに `storage_reserving` を返す。`docker create` は `docker` の実行器に掛けた判定に当たらないので、操作の側でも確かめる
- **ホストのパスと Docker のソケットはマウントしない**。引数にマウントの項目が無く、組んだ引数も `host.ts` の検査を通す
- **プロジェクトのイメージは、要約値だけで指す**。名前の `nd-project` は本体が付けるので、nd ランタイムが組み立てたもののほかは使えない。共通のイメージは裏で組み立て直されるので、Dockerfile から名前を計算し直すと、組み立てと作成の間に名前が替わりうる。`project_image_find` の答えを使い続ければ、替わらない
- **動いているコンテナへ管理者で打つのは、置き場の決まった配置と CLI の更新だけにする**。`session_exec` はセッションの利用者で打ち、利用者を選べない。一時のコンテナのうち管理者で動かすのは、ボリュームの中の置き場を整える仕事だけで、ネットワークにつながない
- **[承認の証拠](ndf-contract.md#承認の証拠) の配置は、頼める操作にしない**。会話を読むコンテナの部分が乗っ取られたときに、本人の承認を作れてしまうためである。本体が、サービスから受けた答えから置く
- **シークレットと証明の値は、引数にも結果にも載せない**。頼む側が渡すのはセッションの ID と世代だけである。シークレットを置けなかったときの出力は渡した値を伏せて返し、証明を置けなかったときは、出力を返さない
- **操作の本体のコマンドの時間切れは、終了コード 124 の結果で返す**。コマンドの結果を返す操作では、種類（`error`）だけを見ると、イメージの組み立ての時間切れを組み立ての失敗と取り違える。頼む側は終了コードも見る
- **打てなかったか、途中でやめたときは、種類と理由を返す**。種類は、`docker` のコマンドが無い `docker_unavailable` などのセッションの失敗の種類か、出力が進まずに打ち切った `stalled` である。先に相手のコンテナをラベルで確かめる操作で、その確かめを打てなかったときだけは、エラーのコード（時間切れなら `ETIMEDOUT`、コマンドが無ければ `ENOENT`）になる。始め直すかは、頼む側が決める
- イメージの組み立ての進み具合は、本体の中で直に呼ぶときだけ、出力のかたまりで受けられる。通り道の応答は 1 回なので、コンテナの部分へは届かない。判断を移すときに、渡し方を決める
- ログイン・ndf設定・再開用のコピーの一時のコンテナは含めない。それぞれの機能をコンテナの部分へ移すときに、要る操作を足す

## 指示と知らせ

フロントの操作は、マシンへの指示を行に残すだけで、コンテナには触れない。nd ランタイムが指示を受け取り、進んだ段階と結果を知らせる。

```mermaid
sequenceDiagram
    participant W as フロント
    participant A as API
    participant N as nd ランタイム
    W->>A: 始める・停止・再開・削除・実行の続き
    A->>A: 指示を残し、世代を 1 つ進める
    W->>A: 一覧を読む
    A-->>N: 指示があると知らせる（WebSocket。届かなければハートビートの応答）
    N->>A: 指示を受け取る
    loop 段階ごと
        N->>A: 今の段階
    end
    N->>A: 動いた・止まった・消した・失敗した・未保存のものがある
```

| 操作・経路 | 決まり |
| --- | --- |
| `session_containers.create`・`resume` | 持ち主が今席を持つチームの、プロジェクトに登録したリポジトリだけを受ける。外は 404 か 409 `repo_not_in_project`。再開では、止めている間に移ったプロジェクトの、今のチームで判定する。[登録を解除したか別のリポジトリに変えた ndf-home](ndf-home-removal.md#登録の解除) のセッションの再開は 409 `work_repository_removed` で断る。再開を受けた時刻を `resumed_at` に残して list で返し、フロントはこれより前に届いた [キュー](session-queues.md#セッションのキュー) を止まる前の値とみなす。渡すシークレット（`secret_ids`）と [クラウドの 1 時間の証明](secrets.md#渡し方) のクラウド（`clouds`）を選び、行に残す（[始めるとき](secrets.md#始めるとき)）。`create` は、始めた会話へ送る [最初の文](api.md#最初の文) も受ける。`secret_ids` は、[後から渡した](secrets.md#動いているセッションへ後から渡す)分も含めて、`clouds` とともに list で返す。マシンとつながっていないか Docker を使えなければ 409 `containers_unavailable`。[使用するチーム](machine-security.md#開発してよいリポジトリの許可) でなければ 409 `team_not_enabled` |
| `session_containers.resume` の `to_machine_id` | 停止中で、終わっていない指示の無いセッションを、自分の別の PC で [再開する](../session-move.md)。移す先の PC で再開と同じ照らしを通し、始める指示を出す。元の行は停止中のまま `moving_to` を持つ。ほかの人の PC は 404、停止中でなければ 409 `state_mismatch`、使える機能 `session_move` を知らせない PC は 409 `runtime_outdated`、64 個に達した PC は 409 `session_containers_full`、[再開用のコピー](../session-move.md#コピーの受け渡し) が無いか期限の過ぎたセッションは 409 `carry_missing`、コピーの宛先でない PC は 409 `carry_not_for_machine`。フィーチャートグル `session_move` が Off の間は 404 `feature_disabled`。移している途中の始める指示には、[コピーを戻す印](../session-move.md#移した先での戻し方) を付ける |
| `session_containers.stop`・`delete` | 席を外れた後も受ける。自分のマシンの片付けを止めない。支度の途中の `force` と `resume` は [支度の進みと切り替え](session-restarts.md#支度の進みと切り替え)。別の PC へ移す準備の途中では、停止は取りやめになり、削除は 409 `state_mismatch` で断る。[ミッションの証明](../mission-freedom.md#受ける側でできていること) では、失う作業があると分かっている削除を 403 で断る |
| `session_containers.rename` | 名前を変える。名前は外せず、`null` と空の名前は形の誤りで断る（[名前と短いセッション ID](local-conversation.md#名前と短いセッション-id)）。指示を残さず世代も進めないので、止めたセッションとマシンとつながっていないセッションも受ける。削除の途中は 409 `state_mismatch`。同じ名前の 2 回目は何も書かない |
| `session_runs.continue` | 動いているセッションの、止まった実行 1 つの続きを始める指示を残す。再開と同じ照らしを通す。フロントが見せた実行の最終更新（`updated_at`）と今の値が違うか、止まっていなければ 409 `state_mismatch`。[この機能](runtime-update.md#使える機能の知らせ)を知らせない nd ランタイムと、`mission_development` を知らせない nd ランタイムのミッションのセッションには 409 `runtime_outdated`。テーマの相談では 404。結果は `session_containers.list` の `continued_run` で返す。`continued_run` には、指示したときに止まっていた工程と理由（`run_step`・`run_reason`）も残し、フロントは続きがまた止まったときに同じ所で止まったかを見分ける。始める途中で停止か削除を指示すると、続きは失敗として残る |
| `session_runs.dismiss` | 止まった実行を [一覧から外す](web-navigation.md#止まった実行の対処)。指示は残さず、コンテナの行の `dismissed_runs` に Issue の番号と時刻を 30 件まで持つ。最終更新がその時刻より後の実行は、また一覧に出る。止まっているセッションでは、止まる間に進んだ最終更新がまだ届いていないので、押した時刻までを外す |
| `session_queue_items.dismiss` | 実行の無い止まったキューの項目（リリースの失敗など）を [対処済みにする](web-navigation.md#止まった実行の対処)。指示は残さず、コンテナの行の `dismissed_items` に項目のリポジトリ・名前・理由を 30 件まで持つ。同じ項目の前の印は置き換える。キューの項目は、リポジトリ・名前・理由のそろうものを指す（NDF は、失敗したリリースと、同じ種別を出すかの質問を、同じリポジトリ・名前で並べる）。フロントが見せた理由の項目が今のキューに無ければ 409 `state_mismatch`。理由の違う失敗は、また一覧に出る |
| `session_queue_order.update` | [順番待ちの並び順](session-queues.md#順番待ちの並び順) を変える頼みを、行の `queue_order` に最新の 1 つだけ持つ |
| `session_queue_issues.add` | [計画に無い自分の Issue / チケット](own-issues.md#計画に入れる) を計画に入れる頼みを、行の `queue_adds` に 20 件まで持つ |
| `session_context_extensions.answer` | [会話の量の上限の延長](../context-extension.md#api-とフロント) の待ちに答える。答えは 1 つだけで、先に届いた方が通る。フロントのトーストが使う |
| `session_containers.list` | 自分のマシンの分だけを返す。[短いセッション ID](session-claude.md#短いセッション-id) の番号を `short_id` で返し、無ければ null にする。範囲を選んだ委任も読める（[ndf-home の分](work-repository.md#会話を残す長さ) を除く）。本人のログインかミッションの証明で読んだとき、残して 10 秒以内の指示があれば、そのマシンへ知らせる（[理由](machine-inputs.md#手元の会話へ送る操作)）。[別の PC で再開する](../session-move.md#サービスの側) ための、移す先と移す前の PC・使えるコピーの期限と宛先と外した数、移した先の行が受け取ったコピーの外した数も返す。使えるコピーは停止中の行に、受け取ったコピーは移した先の行にだけ付け、元の PC に残る分を削除できるか（`carry_settled`）は元の PC の移動済みの行にだけ付ける。どれもフィーチャートグル `session_move` が Off の間は付けない。動いている行には、本人のログインとミッションの証明にだけ、[延長の待ち](../context-extension.md#api-とフロント) も付ける。同じ 2 つには、承認待ちが変わったと分かる値 `approvals_mark` を添える（[使い方](web-data.md#承認待ちの読み直し)） |
| `/v1/machine/session_instructions/list` | 終わっていない指示を、終わったと知らせるまで同じ形で返す。`editors` を付けた nd ランタイムには、開いたセッションのエディターの nd ランタイム用の接続チケットを 1 回だけ添える。`browsers` を付けた nd ランタイムには、[手元の Chrome への接続](browser-connections.md) のチケットを同じように添える。`terminals` を付けた nd ランタイムには、[ターミナルパネル](../terminal-panel.md#api-の操作) の開いてよい ID と終えさせる ID を添える。持ち主が席を持つ、使用するチームの一覧も添える。[ndf-home のリポジトリの相談](work-repository.md#相談のコンテナ)・実行の続きを始める指示・[既存のプロジェクトへ伝える](work-repository.md#既存のプロジェクトへ伝える) 指示 `hand`（渡す文を添えて 1 回だけ）は、扱えると答えた nd ランタイムにだけ返す。始める指示には、要る [クラウドの CLI](secrets.md#aws-と-google-cloud) を添え、[クラウドの 1 時間の証明](secrets.md#渡し方) を渡すと決めたものには、受け取れると答えた nd ランタイムにだけ印を付ける。相談を始める指示には、写しを作れると答えた nd ランタイムにだけ、選んだ [材料](work-repository.md#材料を足す) のうち持ち主に今も見えるものを添える |
| `/v1/machine/session_secrets/list` | 始める途中か [今の組をまだ置いていない](secrets.md#届ける道) 動いているセッション 1 つに渡す [シークレット](secrets.md#コンテナへの展開) の今の組を、要求の公開鍵で包み、版を添えて返す。ミッションのセッションの組が 1 回の量に収まらなければ、[分けて返す](secrets.md#ミッションのセッションへ渡す)。動いているセッションの組がすべて消えていれば、空の組を返して前の値を消させる。渡せなければ、理由を付けずに `sealed` を null で返す |
| `/v1/machine/cloud_tokens/list` | 始める途中か動いているセッション 1 つに渡す [クラウドの 1 時間の証明](secrets.md#渡し方) を、要求の公開鍵で包んで返す。渡せないときの形はシークレットと同じ |
| `/v1/machine/mission_tokens/create` | 動いているミッションのセッション 1 つに [ミッションの証明を発行し](../mission-freedom.md#証明の発行)、要求の公開鍵で包んで返す。渡せないときの形はシークレットと同じ。フィーチャートグル `mission_token` が Off の間は 404 `feature_disabled` |
| `/v1/machine/connector_proofs/create` | 始める途中か動いているセッション 1 つに [コネクタの証明](../connectors.md#コネクタの証明) を発行し、要求の公開鍵で包んで返す。渡せないときの形はシークレットと同じ。フィーチャートグル `connectors` が Off の間は 404 `feature_disabled` |
| `/v1/machine/session_reports/create` | 今の世代の指示の知らせだけを行に当てる。前の世代の知らせには `closed` を返す。動いた知らせには、クローンで分かった NDF の設定の有無（`.ndf/` にコミットしたファイルがあるか）と、リモートのブランチ（最後のコミットの新しい順に 30 個まで）と、セッションに連携した GitHub のアカウントの名前（`github_login`。読めなければ付けない）を添える。再開でもクローンを確かめ直して知らせ、値の無い知らせでは前の値を残す。`session_containers.list` が `repository_facts` で返し、[新しいセッション](web-screens.md#セッションを始めてから指示するまで) が使う。シークレットを置けた知らせは [届ける道](secrets.md#届ける道) に書く |
| `/v1/machine/session_carries/claim` | Claude Code を起こす直前に、今の世代の始める指示で起こしてよいかを答える（`granted` か `closed`）。別の PC から移す準備の途中なら、要求の照合と同じトランザクションで元の行を移動済み（`moved`）にする。このマシンに無いセッションは 404。nd ランタイムは、移している途中のセッションと、フィーチャートグル `session_move` が On の間のすべての始める指示で呼ぶ（Off の間の例外は [受け取り方](machines.md#再開用のコピーの受け取り方)）。断られるか、60 秒の間に答えが届かなければ起こさない |
| `/v1/machine/session_carries/create`・`complete`・`get`・`settle` | [再開用のコピー](../session-move.md#コピーの受け渡し) の送り先と受け取り先を、期限 10 分の署名した URL で渡し、置き終えたことと受け取り終えたことを受ける。`create` と `complete` は元の PC が、`get` と `settle` は移した先の PC が呼ぶ。コピーを作らないと決めた PC の `create` と `complete` には `closed` を返す。`settle` は、元の PC の移動済みの行に、受け取り終えた印（`carry_settled`）を残す。コピーの行は消えるので、元の PC に残る分を消してよいかを後から見分けるためである。コピーが期限か切り替えで先に消えていても、移した先は戻し終えてから知らせるので、印を付ける。印は `claim` が `false` で付け、一覧にも [出す](../session-move.md#元の-pc-に残る分)。同じ PC へもう一度移すと、行ごと作り直されて消える |

- 始める・停止・再開・[再起動](session-restarts.md#再起動)・削除と、止まった実行の続き・一覧から外すことは、持ち主本人のログインと [ミッションの証明](../mission-freedom.md#受ける側でできていること) だけが行える。ほかの人には 404、委任には 403 を返す
- 同じ指示をもう一度受けても、行を書かずに今の状態を返す。途中で別の指示が来たら、nd ランタイムは今の段階の終わりで前の指示をやめる
- 停止の後に [再開用のコピー](../session-move.md#コピーを作る時) を作っている途中なら、nd ランタイムは作りかけを捨て、作業場所を使う一時のコンテナが消えてから次の指示を行う
- 指示の無い間は、ハートビートに載る実際のコンテナに行を合わせる。PC や Docker の停止で止まれば停止中（[自動の再開](storage-reserve.md#止まる前のセッションの再開) の印も残す）に、消えていれば失敗にする。失敗の行も、コンテナと今の会話が動いていれば `running` に戻す。再開すると、残ったボリュームから作り直す
- 行の状態を変える書き込みには、変わる前と後の状態を添える。確定すると、[状態の変化の行](../server-diagnosis.md#足すログ) がサーバーのログに残る。添えずに書くと、止まった・失敗したなどの変化をログから追えない
- 移動済みの行には、始める・再起動・続きの実行の指示を出さない（409 `state_mismatch`）。元の PC でコンテナが動いていれば、ハートビートを受けたときに強制の停止を指示する。止まった後も移動済みのままにする。元の PC の行の削除は、移した先が [受け取り終えるまで](../session-move.md#元の-pc-に残る分) 409 `state_mismatch` で断る
- 持ち主が席を失ったチームの、動いているか準備しているセッションには、ハートビートを受けたときに停止の指示を出す（[席を外したとき](secrets.md#消す移す外れる)）
- 一時停止の間は、nd ランタイムが指示を受け取らず、知らせも送らない。API も始める・再開を断る。[PC を休ませている](../pc-stop.md#作った所) 間も `machine_stopped` で断る。Docker を使えるかは、ハートビートの値で見る
- 1 台のマシンに作れるのは 64 個まで

世代は指示にだけ載って届く。nd ランタイムは、最後に受けた指示の世代を状態ディレクトリ（`session_generations`）に残し、指示の無い間に API へ送る [手元の Chrome への接続の頼み](../local-browser.md#nd-ランタイムとの間の形) と、[ミッションの証明](mission-tokens.md) の頼みに添える。

始める・再開するときは、次の段階を順に進む。どの段階も、済んでいれば飛ばす。

| 段階 | すること | 失敗の種類 |
| --- | --- | --- |
| `image` | Docker の版を見てイメージを用意する。PC の [予備タンク](storage-reserve.md) を確かめる前は、用意せずに断る | `docker_unavailable`・`docker_too_old`・`storage_reserving`・`image_failed` |
| `access` | ボリュームと収集コンテナを用意し（収集コンテナのイメージは [最新を取り](session-images.md#版を固定しない)、前のイメージのものは作り直す。再起動の設定は無し）、マシンの `gh` のログインでリポジトリへ push できるかを GitHub に聞く | `github_login_required`・`repo_not_writable`。GitHub に確かめられなければ `clone_failed` |
| `project_image` | [プロジェクトのイメージ](project-images.md#プロジェクトのイメージ) を用意する。テーマの相談は飛ばす | 失敗にせず共通のイメージで始める |
| `container` | コンテナを作って起動する。別の PC から移ってきたときは、先に [作業場所を始めの中身にする](../session-move.md#前の作業場所が残っているとき) | `name_taken`・`container_failed`・`carry_failed` |
| `repository` | clone する | `clone_failed`・`issue_authors_open`（[公開リポジトリ](machine-security.md#公開リポジトリ)） |
| `carry` | 別の PC から移ってきたときだけ、受け取った [再開用のコピー](../session-move.md#移した先での戻し方) を作業場所へ戻す | `carry_invalid`・`carry_failed` |
| `sidecar` | `docker` を使うリポジトリと、ミッションのセッション（ndf-home のほかのリポジトリも clone して開発するため）だけ、[作業場所の権限](#中の利用者の番号) を付け、[設定を置いて](storage-cleanup.md) サイドカーを起こす | `container_failed`。ミッションのセッションは [失敗にせず始める](#サイドカーを起こせないとき) |
| `secrets` | 渡すシークレットか [クラウドの 1 時間の証明](secrets.md#渡し方) があるときと、アカウントの全部を受け取るミッションのセッションで、受け取ってコンテナの中の [メモリの上の置き場](secrets.md#コンテナへの展開) に書く。証明は、以後も期限の前に入れ替える | `secrets_unavailable`。0.9.0 より前の nd ランタイムには指示を渡さず `runtime_outdated`。証明を受け取れない前の版には、証明の無いまま始めさせる |
| `claude` | [tmux の設定](session-terminal.md) と [hook の元になる nd ランタイム](machine-conversations.md#動いているセッションへの反映) を今の版に置き直し、[AI の CLI を最新にし](session-images.md#ai-の-cli-を最新にする)（要る [クラウドの CLI](session-images.md#クラウドの-cli) も無ければ入れる）、[NDF を新しくし](session-handoffs.md#自動要約より先に中継を切り替える)、[PC の NDF の設定を渡し](ndf-settings.md#正本と受け渡し)、[起こしてよいかを確かめ](../session-move.md#2-台で動かさない守り)、hook を入れ、Claude Code を起動し（[会話が始まらなければ 1 回起こし直す](machine-conversations.md#始まらない会話の起こし直し)）、停止で中断したキューと実行を続け、停止のときに順番待ちだった実行を戻す | `claim_failed`・`claude_login_required`・`claude_failed` |

相談（[ミッションのセッション](work-repository.md#ミッションのセッション) も）では、`repository` の clone は [コンテナの中で](work-repository.md#clone-と-push) 行う。テーマの相談では、サイドカーもスーパーバイザーも起動しない。ミッションのセッションは、[開発のセッションと同じ段階](../mission-freedom.md#新しい形) を通り、`claude` の前に `secrets` で [アカウントのシークレット](secrets.md#ミッションのセッションへ渡す) を置く。テーマの相談には置かない。`claude` では、ミッションのセッションにだけ、[オンボーディングの定義とミッションシナリオの手順書](work-repository.md#ミッションのセッション) を、Claude Code を起こす前に置く。フィーチャートグル `mission_token` が On なら、[ミッションの証明](mission-tokens.md) で呼ぶ API の宛先も置く。証明は、始めたと知らせた後に届く。NDF に [承認の証拠](ndf-contract.md#承認の証拠) との照合を求めるファイル `mode` も、同じ時に root で置く。無いまま始めると、中の AI が打った承認を NDF が見分けられないので、置けなければ `container_failed` の失敗にして始めない。前の版が置いた、道具を断つ管理の設定は、テーマの相談も含めて [Claude Code を起こす前に消す](work-repository.md#渡すものと渡さないもの)。nd ランタイムが会話のコンテナに入らずに差分を読む作業場所を見つけられるよう、リポジトリとブランチのラベルを付ける。ラベルか、GitHub・Codex・Kiro のログインの無い前のコンテナは、始める・再開するときに、ボリュームを残して作り直す。

使用するチームの写しに無い指示は、段階に進まず `team_not_enabled` の失敗にする。

失敗には段階・種類・コマンドの出力の末尾が残り、フロントは種類から「何をすればよいか」の文を選ぶ。出力は、秘密の形に当たる文字と、渡したシークレットの値を伏せてから残す。始める・再開するときの失敗は、同じ中身を nd ランタイムのログにも [残す](machine-conversations.md#始まらない会話の起こし直し)。

## 作る・止める・再開する・削除する

| 操作 | すること |
| --- | --- |
| 作る | [段階](#指示と知らせ) のとおりに進み、Claude Code を `ndf relay spawn` で tmux の中に起動する。[許可の確かめは外す](session-claude.md#許可の確かめを外す)。[セッションの Claude への案内](session-claude.md#セッションの-claude-への案内) を渡す |
| 停止 | [起動の後の入れ替え](session-claude.md#セッションの-claude-への案内) に失敗していると、コンテナの手順（`session.sh`）が前の版なので、まず入れ替える。キューは `ndf supervisor --pause`、キューの外の実行は、作業場所のすべての clone（主リポジトリとサブリポジトリ）で `ndf run --stop <番号>` を並べて打って区切り、会話の ID を残して `docker stop` で止める。区切りは 120 秒待ち、過ぎたら今の工程を捨てる。止めた実行には [中断の印](session-queues.md#セッションのキュー) の元の記録と再開で続ける番号を、clone の場所を添えて残す。キューの外で順番待ち（`queued`）の実行は止めず、番号・clone の場所・待ち始めた時刻を残す。止めた後、ボリュームに残る未保存の変更を削除と同じ方法で数え、あるか数えられなければ知らせに添え、フロントが [サイドバーに残すもの](local-conversation.md#サイドバーに残す停止中のセッション) を決める。停止の失敗にはしない。PC の再起動などで止まったら数えない。強制でなければ区切った後に [支度](session-restarts.md#できている支度)（引継ぎ文書と push）をする。支度は 15 分まで待つ。[強制](session-restarts.md#強制) は区切りも支度もしない |
| 止まった実行の続き | 手順を今の版に入れ替え、`ndf run <番号> --detach` を打つ。始まったことだけを知らせ、進みは [キュー](session-queues.md#セッションのキュー) で届く。始められなければ `run_not_started` と出力の末尾を知らせ、セッションは動いたままにする |
| 再開 | 同じコンテナを `docker start` で起こし（[シークレットの置き場](secrets.md#コンテナへの展開) が無いコンテナだけは作り直す。要るクラウドの CLI は作り直さずに入れる）、`claude --resume <会話の ID>` に [続きを始める文](session-restarts.md#再開した会話に続きを始めさせる) を添えたものと、スーパーバイザーを起動し直す。許可のモード・起動の前の置き直しと更新・PC の NDF の設定の受け渡しは作るときと同じ。tmux の中のプロセスは停止で消えるので、NDF の記録から続ける。人が中断していたキューは、中断のままにする。キューの外の実行は、停止の手順が区切ったものだけを、記録した clone の中で `ndf run <番号> --detach` を打って続け、停止のときに順番待ちだったものを同じコマンドで戻す（[決まり](session-queues.md#セッションのキュー)） |
| 削除 | push していないコミット・保存していない変更・stash を、すべての作業場所で調べる。リポジトリの外に置いたファイルも数える。1 つでもあるか、調べられなければ、消さずに数をフロントへ返す。人がその数を確かめた削除だけが、コンテナとセッションのボリュームを消し、nd ランタイムが PC に置いた [引き継がなかったものの一覧](machines.md#モジュールの構成) も消す。数が変わっていれば、もう一度聞く。調べるのは、ボリュームを読むだけで外とつながらない一時のコンテナである。動いていれば、止めた後にもう一度数える。`.gitignore` に当たるファイルは数えない |

- **コンテナの名前は `nd-<セッションの ID>` にし、ラベルにもセッションとマシンの ID を付ける**。同じ指示を 2 回受けても、Docker が同じ名前を拒むので 2 つできない。フロントの置き場の ID もセッションの ID にそろえる。nd ランタイムを起こし直した後も、ラベルで探せる。ラベルの無いコンテナと、別の登録が作ったコンテナには触れず、失敗にする
- **ホスト名と `NDF_MACHINE` は、セッションの ID から決めた同じ値（`nd-` と ID の末尾 12 字）に固定する**。GitHub のラベルに入るので 50 字に収める。コンテナを作り直しても変えない。NDF は Issue のロックと、スーパーバイザーの記録を、この名前で見分ける。Docker の既定では作り直すたびに変わり、自分のロックが最長 2 時間（`run.lock`）解けず、止まったスーパーバイザーも動いていると誤って判定する。同じ名前でも、プロセスの開始時刻が違えば NDF は止まったと分かる。別のセッションには別の名前を付け、互いの Issue を取り合わせない
- **コンテナには `NDF_ASK_SCREEN=1` も渡す**。中の会話が `ndf ask` で出した質問と検証依頼を、フロントが読んで回答を返す印である（[質問を会話の中で受ける](decisions.md#質問を会話の中で受ける)・[検証依頼](decisions.md#検証依頼)）。テーマの相談には渡さない。質問の写しを、会話のほかに残さないためである。この印の無い前のミッションのコンテナは、次に始める・再開するときに、作業場所を残して作り直す。渡してよい環境変数は、ほかに `ND_RELAY_CONTAINER_NAME`（フロントに出す名前）と `NDF_HOST_DISK_FILE`（PC 本体の空き）だけにする
- **作業場所は clone で持ち、ホストのフォルダをマウントしない**。macOS のファイル共有の遅さを避け、コンテナからホストのファイルに届かせない。ブランチと `.worktrees/` も clone の中に残る

| 置き場 | 中身 | 消えるとき |
| --- | --- | --- |
| セッションのボリューム | `/work`（clone と作業場所）、NDF の状態、Claude Code の設定とプラグイン | セッションの削除 |
| 認証ボリューム | [認証情報の置き場](machine-auth.md#認証情報の置き場) | 自動では消えない。登録を解除した後に手で消す |
| メモリの上の `/run/nd-secrets` | 渡した [シークレット](secrets.md#コンテナへの展開)・[クラウドの 1 時間の証明](secrets.md#渡し方)・[ミッションの証明](mission-tokens.md) | コンテナの停止 |
| `nd-relay` の `<セッションの ID>/` | 会話ログとセッションファイル。自分の分だけをマウントし、ほかのセッションの答えの置き場に書けなくする | 今の後片付けと同じ |

コンテナは、管理者でない利用者・`--cap-drop ALL`・`no-new-privileges` で動かし、ポートを公開しない。中で `sudo` は使えない。OS のパッケージが足りないリポジトリは、テストを `docker compose` の中で動かす。作る引数は、打つ直前に決まった形か調べ、ホストのフォルダ・ソケット・特権・ポート・決めていない環境変数・シークレットの置き場のほかの `--tmpfs` があれば打たない（[I29](machine-security.md)）。

### バトラーを常駐させる

テーマの相談のほかのコンテナには、承認待ちと問い合わせの依頼を捌く会話（バトラー）を別の中継で常駐させる。決まりと理由は [バトラーに替える](decisions.md#バトラーに替える) にある。ここでは、`session.sh` の `start` がオーガナイザーの起動の後に立て（立たなくてもセッションは始める）、nd ランタイムがハートビートごとに `session.sh` の `butler` を裏で打つ。打っている間と、始める・止める手順の途中には重ねない。

## コンテナの中の Docker

`docker` を使うリポジトリ（compose のファイルか Dockerfile を持つもの）のセッションと、ミッションのセッションにだけ、セッションごとに rootless の Docker をサイドカーとして付ける。

| 案 | 隔離 | 判断 |
| --- | --- | --- |
| ホストの Docker のソケットを渡す | 無い。ホストのディスクをマウントするだけで、マシンの管理者（Docker Desktop では VM の管理者）になれ、ほかのセッションにも届く | 選ばない |
| ソケットの前に、操作を選ぶ中継を置く | コンテナを作れる限り、引数で抜けられる。引数まで調べる中継は保守が続かない | 選ばない |
| 特権を付けた Docker in Docker | ソケットと同じく、ホストのデバイスに届く | 選ばない |
| rootless の Docker のサイドカー | 特権が要らない。中で管理者になっても、外では普通の利用者である | 選ぶ |
| 同じコンテナの中の Podman | サイドカーは減るが、緩めた設定が Claude Code のコンテナに掛かる。`docker compose` との差も残る | 選ばない |

- サイドカーには、seccomp・AppArmor・`/proc` の保護の解除（`systempaths=unconfined`）と `/dev/net/tun` を渡す。どれかを欠くと起動しない。緩めるのはサイドカーだけで、`--privileged` は付けない
- セッションのコンテナとネットワークを共有する。テストは今までどおり `localhost:<ポート>` に接続でき、別のセッションとポートがぶつからない
- `/work` を同じパスでマウントするので、compose の相対パスのマウントも同じ場所を指す。ソケットはセッションのボリュームに置く
- 取ったイメージはセッションごとに持つ。セッションの数だけディスクを使うが、別のセッションが置いたイメージを使わされない
- cgroup を使えないので、中で指定したメモリの上限は効かない。サイドカー全体に [メモリの上限](#サイドカーのメモリの上限) を掛ける
- セッションのコンテナを起こし直すとネットワークが替わるので、サイドカーは必ずその後に起動する
- サイドカーのイメージ（`docker:dind-rootless`）は、始めるときと再開するときに最新を取る。止まっているサイドカーが前のイメージなら、作り直す。中で取ったイメージは別のボリュームにあるので残る。動いているサイドカーは作り直さない。最新を取れなければ、ログに `session_sidecar_image_not_pulled` を残し、手元のイメージで始める
- サイドカーのビルドキャッシュは 10 GB までに保つ（[ビルドキャッシュの上限](storage-cleanup.md#判断の要らない片付けと抑制と停止)）

### サイドカーを起こせないとき

起動に失敗して終わったサイドカーは、応えるのを待たずに失敗とみなす。

| セッション | 動き |
| --- | --- |
| Docker を使うリポジトリの開発のセッション | `sidecar` の段階の `container_failed` で失敗にする。準備のページに、サイドカーの出力の末尾と [直し方のマニュアル](../manual/docker-sidecar.md) へのリンクを出す |
| ミッションのセッション | Docker の無いまま始める。ログに `session_sidecar_not_started` を残す。Docker を使わない会話まで止めないためである |

- ミッションのセッションでは、理由（サイドカーの出力の末尾。渡したシークレットの値は伏せる）をセッションの行の `docker_problem` に残し、会話の見出しに 1 回だけ、同じリンクを添えて出す。起こせなかったサイドカーは消し、次に再開したときに作り直す。起こせれば `docker_problem` も消える
- nd ランタイムは同じ理由を root でコンテナの `/opt/nd-session/docker-problem.json` に置き、会話の案内がそれを読む。AI は、Docker の要る作業を頼まれたときだけ伝える。置けなくてもセッションは始め、ログに `docker_problem_not_noted` を残す

### 利用者の番号を置き換える Docker

PC の Docker が rootless か `userns-remap` だと、コンテナの中で使える番号は 0〜65535 番ほどしか無い。サイドカーのイメージは、中の利用者に 100000 番から 65536 個を割り当てるので、無い番号の割り当てになり、カーネルが `newuidmap: write to uid_map failed: Operation not permitted` で拒む。

nd ランタイムは、サイドカーを起こす前に、一時のコンテナの `/proc/self/uid_map` で使える番号の数を読む。165536 個に足りなければ、1〜999 番と 1001〜65535 番を割り当てる `/etc/subuid` と `/etc/subgid` をサイドカーに置く。中の 0〜65534 番を使え、中の 1000 番は 1001 番になるので、[作業場所の権限](#中の利用者の番号) も 1001 番に付ける。片付けの一時のサイドカーも同じにする。足りているとき、数を読めないとき、65536 個にも足りないときは、イメージの既定のまま変えない。65536 個に足りない PC では上の範囲も割り当てられず、起動は失敗するので、[マニュアル](../manual/docker-sidecar.md) で PC の割り当てを増やす。

2026-12-27 に、rootless の Docker（Engine 29.10.2・arm64）の上で確かめた。

| 条件 | 結果 |
| --- | --- |
| 既定の範囲（100000 番から） | `newuidmap: write to uid_map failed: Operation not permitted` |
| 上の範囲 | 起動した。中で 0 番・1000 番・65534 番のコンテナが動き、0 番と 1000 番は権限を付けた作業場所に書けた |
| 上の範囲に `no-new-privileges` を足す | `newuidmap: Could not set caps` |
| 上の範囲で、`newuidmap` のファイルの権限（capability）を落とす | `newuidmap: Could not set caps` |
| 上の範囲で、コンテナから `SETUID` を外す | `fork/exec /usr/bin/newuidmap: operation not permitted` |

### サイドカーのメモリの上限

上限は、Docker が使えるメモリの半分を基本にする。使ってよい最大の量で、確保しておく量ではない。どのマシンでも同じ値にしないのは、小さい値ではメモリの多いマシンでも足りなくなり、大きい値ではメモリの少ないマシンで多すぎるためである。

| Docker が使えるメモリ | 上限 |
| --- | --- |
| 8 GB より多い | 半分（30 GB なら 15 GB） |
| 4〜8 GB | 4 GB |
| 4 GB より少ない | Docker が使えるメモリと同じ |
| 読めない | 4 GB |

- Docker が使えるメモリは、[同時実行の上限](runner.md#同時実行の上限) と同じく `docker info` の `MemTotal` で見る
- スワップは、メモリと同じ量まで使わせる（`--memory-swap` はメモリの 2 倍）
- 今あるサイドカーは、セッションを再開するときと、nd ランタイムが起動した後の最初の見回り（1 分ごと）で、上限が違えば `docker update` で合わせる。作り直しも再起動もしないので、動いている作業は止まらない
- 今あるサイドカーの上限は、Docker が使えるメモリを読めなければ変えない。4 GB に戻すと、使用中の量を下回ったときに、中のプロセスが強制終了されるためである
- 上限を変えられなくても、記録に `session_sidecar_memory_not_updated` を残して続け、次の見回りで試し直す
- 見回りでは、動いているサイドカーの `/sys/fs/cgroup/memory.events` から、メモリ不足の強制終了の回数（`oom_kill`）を読む。増えたときだけ、nd ランタイムのログに `session_out_of_memory` と、セッションの ID・増えた数（`killed`）・サイドカーを起動してからの数（`total`）を残す。cgroup v1 のマシンでは数えられず、残らない
- nd ランタイムを起動し直した後の最初の見回りは、数えるだけにする。止まっていた間の強制終了は残らない

### 中の利用者の番号

rootless の Docker は、サイドカーの中で動かすコンテナの利用者の番号（UID）を、別の番号に置き換える。中の 0 番は `/work` の持ち主（1000 番）になるが、中の 1000 番は 100999 番になり、`/work` の持ち主と合わない。手を打たないと、`user: "${UID:-1000}:${GID:-1000}"` と書いた compose は `/work` に書けない。

そこで nd ランタイムは、clone の後・サイドカーの起動の前に、`/work` へ ACL（持ち主とグループのほかに、利用者ごとに足す権限）を付け、1000 番と 100999 番の両方に読み書きを許す。ディレクトリには既定の ACL も付けるので、後から作るファイルにも効く。100999 番は、サイドカーのイメージの既定の割り当てでの番号である。[割り当てを変えたとき](#利用者の番号を置き換える-docker) は 1001 番に読み替える。

| 決まり | 理由 |
| --- | --- |
| そのセッションのボリュームだけをマウントし、外とつながらない root の一時のコンテナで付ける | 100999 番が持つファイルにも付けられる。ACL の道具を持たない、前の版のイメージから作ったコンテナのセッションにも効く |
| 始めるときと再開のたびに付け直す。動いているセッションには、停止して再開するまで付かない | 作業の途中で `chmod` などにより狭まった権限が直る |
| グループの権限が無いもの（`600` の鍵など）と、`/work/.nd`（Claude Code の設定と NDF の状態）には付けない | 持ち主だけに見せるものとみなす。中の 1000 番からは読めない |
| 付けられなくても、記録に `session_work_not_shared` を残して始める | ACL の無いファイルシステムでも、中の 0 番は書ける |

| 比べた案 | 選ばない理由 |
| --- | --- |
| 使うべき番号を環境変数で渡し、AI に案内する | 変数の名前がリポジトリごとに違い、リポジトリの側の対応が要る |
| 中の 0 番と 1000 番の両方を、外の 1000 番に対応させる | カーネルが拒む（`newuidmap` が `Invalid argument` を返す） |
| 中の 1000 番だけを、外の 1000 番に対応させる | 中の 0 番と、利用者を指定しない compose が書けなくなる |

| 残る制限 | 扱い |
| --- | --- |
| 中の 0 番と 1000 番のほか（33 番など）は、`/work` に書けない | 番号ごとに許すと際限なく広がる。`user: "0:0"` で動かす |
| 中の 1000 番が `mkdir -m 755` や `chmod 700` で権限を明示したディレクトリの中身は、セッションの利用者が書けず、消せない | 中の 0 番（`docker compose run --user 0:0`）で消す。`755` は次の再開でも直る |
| 中の 1000 番で `git` を打つと、持ち主が違うと断られる（`safe.directory`） | ACL では変わらない。`git` はセッションのコンテナで打つ |

2026-12-16 に、macOS の Docker Desktop（Engine 29.4.3・arm64・ボリュームは ext4）の本物のイメージとサイドカーで確かめた。GitHub と Claude Code の手順だけを偽物にした。

- ACL が無いと、`1000:1000` の compose からの書き込みは `Permission denied` になる。停止して再開すると、`1000:1000`・`0:0`・利用者の指定なしのどれでも、ファイルを作り、書き換え、消せた。作ったファイルは、セッションの利用者も書き換えて消せた
- 同じ `node_modules` に、中の 1000 番とセッションの利用者が続けて `npm ci` を打っても、両方が成功した
- ACL を付けても、`git status` に差分は出なかった
- 10 万個のファイルに付けるのに 0.3 秒だった

Linux の Docker Engine と、ext4 のほかのファイルシステムでは確かめていない。

## 1 つのコンテナに 1 つのセッションにする理由

1 台のマシンに nd ランタイムは 1 つ置き、セッションは原則 1 つのコンテナに 1 つにする。キューもコンテナごとに持つ。

| 決めたこと | 理由 |
| --- | --- |
| 1 台に nd ランタイムは 1 つ | 登録・つながり・同時実行の上限を 1 か所で持てる。2 つあると、同じマシンのメモリを別々に数える |
| 1 つのコンテナに 1 つのセッション | 作業場所・開いているポート・道具の版が、ほかのセッションと混ざらない。止める・再開する・消す単位も 1 つになる |
| キューもコンテナごと | キューの Issue を流すスーパーバイザー（`ndf supervisor`）は、そのリポジトリの作業場所で `ndf run` を起動する。流している Issue の会話がどれかも、迷わず決まる |
| 操作の名前は「新しいセッション」「再開」 | 利用者が始めたいのは会話で、コンテナはその手段である。「コンテナを起動」では、何が始まるかが伝わらない |

「原則」としたのは、利用者が作った開発コンテナでは、1 つのコンテナで複数の会話が動くためである。それは 1 本ずつセッションの一覧に並べる。PC のシェルで始めた会話は扱わない（[理由](machines.md#決めたことと理由)）。コンテナの作り方は [作る・止める・再開する・削除する](#作る止める再開する削除する)、認証は [フロントからの認証](machine-auth.md)、登録は [マシンの用意と登録](machine-setup.md#登録とマシンの確認) にある。

## 実機で確かめたこと

2026-12-14 に、macOS の Docker Desktop（Engine 29.4・arm64）と、Ubuntu 24.04 の Docker Engine 29.9（x86_64・AWS の EC2）で、本物の Claude Code 2.1.346 と NDF 12.2.8 を動かした。モデルの API と、`gh` の応答・clone の元だけを偽物にした。Codex の CLI を入れる前のイメージで、今の時間と大きさは下の値より増える。

| 試したこと | 結果 |
| --- | --- |
| 始める | 初回はイメージの組み立てに、macOS で約 2 分、Linux で 78 秒。2 回目からは、始めてから Claude Code が起動するまで 10〜30 秒。イメージは展開して 1.7 GB、そのうち土台が 0.9 GB |
| `docker compose` を使うテスト | 両方で、`/work` のマウント・`localhost` のポート・`compose run` が動いた。Linux では、2 つのセッションが同じポートを同時に使えた |
| 停止して再開 | 両方で、前の発言を持ったまま会話が続き、スーパーバイザーも同じホスト名で起動し直した。Linux では `docker kill` の後も同じで、サイドカーも続いた |
| 未保存の変更がある削除 | macOS で、数を返して消さず、同じ数を確かめた後だけ消した |
| サイドカーからの脱出 | Linux で、`--privileged` のコンテナは起動できず、`/` のマウントに見えるのはサイドカーの中だけだった |
| メモリ | Linux で何も流していないとき、セッションのコンテナが約 155 MB、サイドカーが 40〜98 MB |

利用者の名前空間を AppArmor で止める設定のままの Ubuntu では、確かめていない。
