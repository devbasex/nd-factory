---
covers:
  - "apps/api/src/modules/local/machine-status-reads.ts"
  - "apps/api/src/modules/local/machine-status.ts"
  - "apps/nd-runtime/src/machine-load.ts"
  - "apps/nd-runtime/src/machine-roles.ts"
  - "apps/nd-runtime/src/machine-status-links.ts"
  - "apps/nd-runtime/src/machine-status-reads.ts"
  - "apps/nd-runtime/src/machine-status.ts"
  - "apps/web/src/screens/frame/entry-page.tsx"
  - "apps/web/src/screens/frame/open-entry.ts"
  - "apps/web/src/screens/frame/status-panel.tsx"
  - "packages/contracts/src/machine-status.ts"
  - "packages/contracts/src/operations/machine-status.ts"
---

# 「ステータス」パネルの中継と、測った値の形

ステータスパネル（[モック](../mock/status-panel/README.md)）は、所有PC の重さと、動いているコンテナ・AI の数を見せる。この文書は、nd ランタイムの測り方と、測った値をパネルへ届ける中継と、API と MCP から 1 回分を読む操作と、値の形と、パネルの入口を受け持つ。

操作はフィーチャートグル `status_panel` で絞る。既定は Off で、Off の間は 3 つの操作のどれも `feature_disabled` で断り、フロントはパネルも入口も出さない。Off にする前に結んだ中継は、15 分の期限で切れる。

まだ無いものは次のとおりである。

- パネルの中身。今は題と空の枠だけで、中継も測定の頼みもまだ呼ばない
- セッションごとの worktree・`.ndf/`・SQLite の大きさと、A/B テストの状況の測定。値の欄を省いて返す

## パネルの入口

| 幅 | 入口 | 開き方 |
| --- | --- | --- |
| 640 px 以上 | アクティビティバーの下側、人のマークの上のアイコン | 出現場所の初期値がサブペインのパネル。1 つだけ開き、開いていればそのタブへ移る。640〜1023 px では、会話と同じペインのタブになる |
| 640 px 未満 | 人のマークのメニューの「ステータス」 | 1 つのページ。上の「戻る」で元のページへ戻る |

見本は、[640 px 以上のパネル](../mock/issue-3838-pc.webp)・[640 px 未満のメニュー](../mock/issue-3838-phone-menu.webp)・[640 px 未満のページ](../mock/issue-3838-phone.webp) にある。

- URL は持たない。どの会話・文書を見ていても開け、見ている場所を失わないためである。パネルを選んでも閉じても、URL は前の中身のままにする
- 開いている間にトグルが Off になると、入口を消し、パネルを閉じる。640 px 未満のページは、最初のページの一覧に替わる。覚えた配置に残っていたパネルも、トグルを読み終えたときに外す
- [システムメッセージの履歴](message-history.md#履歴を見返すパネルとページ)と同じ仕組みで開く。入口を持つ種類を足しても、開く・閉じる・外す処理を種類ごとに書かずに済む。種類とトグルの対応は `ui/panels.ts` の `ENTRY_PANELS`、入口の操作は `screens/frame/open-entry.ts`、ページの枠は `screens/frame/entry-page.tsx` が持つ

## 届け方と、その理由

パネルが中継で「測って」と頼み、nd ランタイムが 1 回分を測って返す。測った値は中継だけを通り、データベースには書かない。

| 決めたこと | 理由 |
| --- | --- |
| 値を中継で届ける | 値は 10 秒ごとに届ける想定である。テーブルに書いてフロントが読むと、読み書きと費用が増え続ける。1 分ごとのハートビートに載せると、10 秒ごとに届かず、だれも見ていない間も測り続ける |
| nd ランタイムから送り続けず、パネルが頼む | ブラウザーが落ちても、頼みが来なければ測定が止まる |
| セッションの中継と行を分け、所有PC ごとに開く | 値は PC 全体のもので、セッションが 1 つも動いていなくても見る |
| 中継を開けるのを本人のログインだけにする | 中継には値がそのまま流れるので、委任に見せないセッションの分を API が除けない |

費用は、開いている所有PC の数と時間に比例し、だれも開いていない間は増えない。PC 1 台を月 44 時間開いて、約 0.15 ドルと見積もっている。

## 中継の操作

どちらも所有PC の持ち主本人のログインだけが使え、委任とミッションの証明には閉じる。ほかの人の所有PC と無い ID には、同じ 404 を返す。フロントがひとりでに開き直すので、[定期の通信の印](contracts.md#定期の通信の印) を付ける。

| 操作 | 中身 |
| --- | --- |
| `machine_status.open` | ブラウザー用の接続チケットを 1 回だけ返し、nd ランタイムを起こす。PC とつながっていないか送信の一時停止中なら `machine_offline`、`machine_status` を知らせない版なら `runtime_outdated`、中継の無い設置なら `editors_unavailable` で断る |
| `machine_status.close` | 中継の両方の接続を切る。もう切れた中継にも同じ結果を返す |

## 1 回分を読む

API と MCP からは、`machine_status.read` で同じ測定の 1 回分を読む。使えるのは、本人（ログインとミッションの証明）と、範囲に「自分の手元のマシン」を選んだ本人の委任である。

```mermaid
sequenceDiagram
    participant C as API・MCP の呼び手
    participant A as API
    participant R as nd ランタイム
    C->>A: machine_status.read（所有PC の ID）
    A-->>C: 受付の ID（read_id）。status は null
    A-->>R: 起こして、ハートビートの応答で受付の ID を渡す
    R->>A: 測った値を、次のハートビートで返す
    C->>A: machine_status.read（所有PC の ID と read_id）
    A-->>C: 今の委任の範囲で絞り、足した値
```

- 頼みと結果は 1 つの行（`MACHINE#<マシン>` / `MACHINE_STATUS_READ#<受付の ID>`）に置き、頼んでから 10 分で消える。測った値はセッションごとのまま持ち、除外と合計は読み直すたびに API が行う
- 読み直せるのは、頼んだ主体だけである。本人のログイン・ミッションのセッション・委任は、同じ本人のものでも別の主体と数える。委任どうしも、委任ごとに分ける
- ほかの人の所有PC・無い ID・「自分の手元のマシン」を選んでいない委任・ほかの主体の受付・期限の過ぎた受付には、同じ 404 `not_found` を返す。どれも PC へは頼まない
- PC とつながっていないか送信の一時停止中なら `machine_offline`、`machine_status_read` を知らせない版なら `runtime_outdated` で断る。`machine_status` と分けるのは、中継だけを受けられる版があるためである
- nd ランタイムは、並んだ頼みに同じ測定の結果をまとめて返す。測れなければ、次のハートビートで届く同じ頼みで測り直す

### 委任に見せる範囲

次のセッションの分は、行だけでなく、コンテナの数・役ごとの数・数えられなかった印・A/B テストの状況からも除く。

- そのプロジェクトを名指しで選んでいない委任への、ndf-home のリポジトリのセッション（所有PC の一覧と同じ判定）
- API に行が無く、どのプロジェクトのものか見分けられないセッション。前の登録や、同じ Docker を使うほかの登録のコンテナ（`foreign_sessions`）と、上限を超えて載らなかったセッションの数（`sessions_remaining`）も含む

答えは、そのセッションが初めから無いときと同じになる。Docker の仮想マシンの値も、見えるセッションの中から読めたときだけ返す。除いたことは答えに書かず、数が呼び手に見える分だけであることを、操作の説明がいつも同じ文で伝える。CPU・空きメモリ・Swap・ストレージと、どのセッションにも付かないコンテナの数は、PC 全体の値なのでそのまま返す。

| 答えの欄 | 中身 |
| --- | --- |
| `containers` | 動いている・止まっているセッションの数、ほかの nd-factory のコンテナの数、nd-factory のものでないコンテナの数 |
| `roles` | 役ごとの AI とプロセスの数と、その和。数えられなかったセッションがあれば `complete` が偽。すべて数えられなければ null |
| `comparisons` | 動いている A/B テストと、それを動かすセッションの ID。空なら期間の外 |
| `sessions` | セッションごとの行 |

## 中継の行

接続チケット・結んだ接続・運び方は、[セッションのエディターの中継](session-editor.md#中継の運び方) と同じものを使う。表 local の行だけを分け、`MACHINE#<マシン>` / `MACHINE_STATUS#<中継の ID>` に置く。セッションに付かないので、セッションとチームの列を持たない。チケット・接続の ID・測った値は置かない。

- nd ランタイム用のチケットは、`/v1/machine/session_instructions/list` を `machine_statuses` を付けて読むときに作り、応答の `machine_statuses` で 1 回だけ渡す。渡していない中継があれば、ハートビートの応答でも指示を読ませる。機能を知らせない版では、この行を読まない
- ブラウザーのチケットが切れた後（60 秒）は、渡さずに切る

| 切るとき | 範囲 |
| --- | --- |
| `machine_status.close` | その 1 本 |
| サインアウト | そのサインインで開いたもの |
| ログインの連携の解除 | その主体で開いたものすべて |
| 所有PC の登録の解除 | その PC のものすべて |
| 開いてから 15 分 | その 1 本。延ばす操作は無く、続けて見るには開き直す |

セッションの停止と、席や使用するチームの変化では切らない。

## 測り方

nd ランタイムは、中継かハートビートの応答で頼まれたときだけ測る。定期には測らない。

| 値 | 測り方 |
| --- | --- |
| CPU の稼働率 | `os.cpus()` の累計を前の回と比べる。前の回が無いか 1 分より古ければ、0.5 秒空けて 2 回読む。パネルを閉じていた間の平均を、今の値として出さないためである |
| 空きメモリ・Swap | Linux と WSL2 は `/proc/meminfo`。macOS は `vm_stat` の空き・ファイルの写し・消してよいページの和と、`sysctl` の `vm.swapusage` |
| Docker の仮想マシンの空きメモリ・Swap | macOS だけ。役ごとの数を数える手順が、コンテナの中の `/proc/meminfo` を一緒に読む。動いているセッションが無ければ null |
| コンテナの数 | Docker の Engine API の一覧を 1 回読み、nd-factory のラベルで分ける。止まっているものも数える |
| 役ごとの AI とプロセスの数 | 動いているセッションごとに、下の手順を Engine API で起こす |
| ストレージの空き・段階と、セッションのコンテナの大きさ | [ストレージの見張り](storage-measurement.md) が最後に測った値と時刻を使う。測り直さない |

- **重ねない**: 測っている間に来た頼みと、測ってから 5 秒以内の頼みには、同じ測定の結果を返す
- **間隔**: 1 回の測定に 1 秒より長くかかったら `next_after_seconds` を 30 に、1 秒以内なら 10 にする
- **測れないとき**: 測れなかった欄だけを null にし、理由のコードを nd ランタイムのログ（`machine_status_unmeasured`）に残す。続いている間は書き足さない
- **頼みを読めないとき**: 測らず、答えも返さない。理由のコードだけを同じログに残し、頼みの中身は書かない
- `docker` のコマンドでなく Engine API を使うのは、10 秒ごとにプロセスを起こす重さを省くためである。接続先が UNIX ソケットでない Docker では、コンテナの数とセッションを読めず null になる

### AI とプロセスの数え方

プロセスの一覧の引数には、指示の文や秘密が入りうる。そのため、コンテナの中の手順（`ps` と `awk`）が数にしてから出し、本体は数の形だけを受ける。手順は 10 秒で打ち切り、そのセッションの数を null にする。引数はコンテナの外へ出さず、ログにも書かない。

| 役 | プロセス |
| --- | --- |
| オーガナイザー | `ndf relay run --name session` |
| バトラー | `ndf relay run --name butler` |
| レフェリー | `ndf supervisor` の `--detached`・`--judge-compare-run` と、`ndf relay run --name secretary-judge-…` |
| ワーカー | `ndf run <番号>` と、`ndf relay run --name secretary-run-…` |

- 数えるのは NDF の Python のプロセスだけである。起動のための `uv` と `sh`、待つだけの `ndf supervisor --wait` は数えない
- AI は `claude`・`codex`・`kiro-cli` のプロセス 1 つを 1 と数え、親をたどって最初に当たる役のものにする。どの役にも当たらなければ `other` に入れる
- 見分けは NDF の起動の引数に頼る。最後に読んだ計画で `ndf run` が実行中なのにワーカーが 0 なら、見分けられなかったとみて、そのセッションの数を null にする。計画は 1 分ごとに読むので、最後の実行が終わった直後にも null になることがある

## 測った値の形

中継の項目の種類 `status`（13）で、パネルが頼み `{ "op": "measure" }` を送り、nd ランタイムが値を 1 回分返す。頼みは場所もコマンドも受けない。形の正本は `packages/contracts/src/machine-status.ts` にある。

| 欄 | 中身 |
| --- | --- |
| `measured_at`・`next_after_seconds` | 軽い数値を測った時刻と、次に頼むまでに空ける秒数 |
| `cpu`・`memory`・`swap` | PC 全体の CPU の稼働率・空きメモリ・Swap |
| `docker` | Docker が仮想マシンの中で動く PC だけにある、仮想マシンの空きメモリと Swap |
| `storage` | [ストレージの見張り](storage-measurement.md) の最後の段階・空き・大きさ・時刻 |
| `other_containers` | どのセッションにも付かないコンテナの数。`foreign_sessions` は、そのうち、このマシンのものと見分けられないセッションに付くものの数（0 なら省く） |
| `sessions` | セッションごとの、動いているか・付いているコンテナの数・役ごとの AI とプロセスの数・A/B テストの状況・大きさ（重い数値）とその時刻 |
| `sessions_remaining` | セッションが上限の 64 を超えたときだけにある、`sessions` に載せなかった数 |

- **測れない欄は null にする**。0 と見分けるためである。省いた欄は、その PC に無いか、まだ測っていないものである。A/B テストの状況の空の並びは、テストの期間の外を表す
- **数は合計にせず、セッションごとに載せる**。合計にすると、委任に隠すセッションの分を API が除けないためである
- **数・大きさ・時刻・セッションの ID と、決まった語だけを載せる**。パス・プロセスの引数・セッションの名前は、形が断る

## テスト

- `apps/web/test/talk-app.test.tsx`: 幅ごとの入口と開き方、「戻る」、トグルが Off のときと既定の値
- `apps/web/test/side-pane.test.tsx`: トグルが Off になって消えたアイコンから、フォーカスの止まる所を戻すこと
- `apps/web/test/panel-layout.test.tsx`: 開くペイン、動かした先の記憶、トグルが Off のときに外すこと
- `apps/api/test/modules/machine-status.test.ts`: 開く・切る操作、断る条件、切れる条件、nd ランタイムへのチケットの受け渡し
- `apps/api/test/modules/machine-status-reads.test.ts`: 1 回分の頼みと読み直し、読める主体、委任に見せないセッションの除外と合計、ハートビートでの受け渡し
- `apps/nd-runtime/test/machine-status.test.ts`: 役ごとの数え方、測れない欄、重ねないことと間隔、中継での受け答え、引数の中の秘密を出さないこと
- `apps/nd-runtime/test/run-machine-status.test.ts`: チケットの受け取りと、中継の値を API へ送らないこと。ハートビートで頼まれた測定の返し
- `packages/contracts/test/machine-status.test.ts`: 測れない欄・省ける欄と、載せない値
