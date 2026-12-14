# 用語集: 手元の会話（`local`）

この文書は `docs/nd-factory/glossary.json` から作る。手で直さない。索引は `docs/nd-factory/glossary.md` にある。

手元のオーガナイザー・手元の会話・会話の項目・手元の入力・共有ディレクトリ・nd ランタイムの会話の機能

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| 手元のオーガナイザー | — | 人が手元のマシンで自分の OS ユーザーとして起動した、NDF の並列開発のオーガナイザー（Claude Code）。サービスが立てる AI のオーガナイザーとは別である | — | — | `docs/nd-factory/detail/machines.md` |
| nd ランタイムの会話の機能 | — | 手元のマシンの nd ランタイムが持つ役目のうち、Claude Code の会話ログを読んでそのままサービスへ送り、画面からの答えと会話を共有ディレクトリへ置くもの。インストールした利用者の OS ユーザーとして常駐し（systemd の `--user`・launchd の LaunchAgent）、コンテナを起こさない。レーン実行の機能とは別のプロセスで動く | — | — | `docs/nd-factory/detail/machines.md` |
| 手元の会話 | — | 1 台のマシンの、Claude Code の 1 本の会話。読めるのはマシンの持ち主本人と、本人が範囲を選んだ委任だけ | — | — | `docs/nd-factory/detail/machines.md` |
| 会話の状態 | — | 手元の会話が今どうなっているか。返事待ち（答えられる問いが開いている）・作業中・待機中（次の指示を待っている）・終わったの 4 つで、nd ランタイムが hook の知らせと Claude Code のプロセスの有無から決める。モデルや使用率を表すセッションの状態とは別のもの | — | — | `docs/nd-factory/detail/machines.md` |
| 手元の入力 | — | 画面から手元の会話へ渡す答えか会話。渡す先は役割がオーガナイザーの手元の会話だけ | — | — | `docs/nd-factory/detail/machines.md` |
| 共有ディレクトリ | — | 利用者の状態ディレクトリの下（Linux・WSL2 は `$XDG_STATE_HOME/nd-runtime/relay/`、macOS は `~/Library/Application Support/nd-runtime/relay/`）に nd ランタイムの設置が作るディレクトリ。利用者の OS ユーザーだけが読み書きする（0700）。Claude Code の hook がセッションファイルを書き（`sessions/`）、nd ランタイムが画面からの入力を置く（`in/`） | — | — | `docs/nd-factory/detail/machines.md` |
| セッションファイル | — | nd ランタイムが入れた Claude Code の hook が共有ディレクトリの `sessions/<会話の ID>.json` に書き、会話が終わると消すファイル。会話の ID・名前・役割・起動の時刻・会話ログの絶対パス・送るかの印などを持ち、会話の中身は持たない | — | — | `docs/nd-factory/detail/machines.md` |
| 会話ログ | — | Claude Code が `~/.claude/projects/` の下に書く会話の記録（JSONL）。nd ランタイムは利用者の権限で読むだけで、書かない | — | — | `docs/nd-factory/detail/machines.md` |
| チャンク | — | nd ランタイムが 1 回に送る、会話ログの続いたバイト列。256 KB まで。送っていないバイト列のうち最後の改行までを 256 KB ごとに切り、1 行が 256 KB を超えるときはその行をバイトで切って複数のチャンクにする。中身は読まない。本文はテーブル `local` の項目に置く | — | — | `docs/nd-factory/detail/machines.md` |
| チャンクのメタデータ | — | nd ランタイムがチャンクに付ける外側の情報。ラッパーの ID・役割・会話ログの ID と世代・開始オフセット・長さ・読んだ時刻・SHA-256・直前の 4 KB の SHA-256（`prev_tail_sha256`）。サーバーが見るのはメタデータと認可だけである | — | — | `docs/nd-factory/detail/machines.md` |
