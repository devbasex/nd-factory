# 用語集: 手元の会話（`local`）

この文書は `docs/glossary/glossary.json` から作る。手で直さない。索引は `docs/glossary.md` にある。

手元のオーガナイザー・手元の会話・会話の項目・手元の入力・共有ディレクトリ・nd ランタイムの会話の機能

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| 手元のオーガナイザー | — | 人が手元のマシンで自分の OS ユーザーとして起動した、NDF の並列開発のオーガナイザー（Claude Code）。サービスが立てる AI のオーガナイザーとは別である | — | — | `docs/design/remote.md` |
| nd ランタイムの会話の機能 | — | 手元のマシンの nd ランタイムが持つ役目のうち、Claude Code の会話ログを読んでそのままサービスへ送り、画面からの答えと会話を共有ディレクトリへ置くもの。インストールした利用者の OS ユーザーとして常駐し（systemd の `--user`・launchd の LaunchAgent）、コンテナを起こさない。レーン実行の機能とは別のプロセスで動く | — | — | `docs/design/remote.md` |
| 手元の会話 | — | 1 台のマシンの、1 本の名前つきのラッパーの会話。役割はオーガナイザーか conductor。読めるのはマシンの持ち主本人と、本人が範囲を選んだ委任だけ | — | — | `docs/design/remote.md` |
| 手元の入力 | — | 画面から手元の会話へ渡す答えか会話。渡す先は役割がオーガナイザーの手元の会話だけ | — | — | `docs/design/remote.md` |
| 共有ディレクトリ | — | 利用者の状態ディレクトリの下（Linux・WSL2 は `$XDG_STATE_HOME/nd-runtime/relay/`、macOS は `~/Library/Application Support/nd-runtime/relay/`）に nd ランタイムの設置が作るディレクトリ。利用者の OS ユーザーだけが読み書きする（0700）。NDF の中継のラッパーがセッションファイルを書き（`sessions/`）、nd ランタイムが画面からの入力を置く（`in/`）。NDF は環境変数 `NDF_RELAY_EXPORT_DIR` でこの場所を受ける | — | — | `docs/design/remote.md` |
| セッションファイル | — | NDF の中継のラッパーが共有ディレクトリの `sessions/<ラッパーの ID>.json` に書くファイル。ラッパーの ID・役割・起動の時刻・NDF のバージョン・包んだ Claude Code の会話ログの絶対パスだけを持つ | — | — | `docs/design/remote.md` |
| 会話ログ | — | Claude Code が `~/.claude/projects/` の下に書く会話の記録（JSONL）。nd ランタイムは利用者の権限で読むだけで、書かない | — | — | `docs/design/remote.md` |
| チャンク | — | nd ランタイムが 1 回に送る、会話ログの続いたバイト列。256 KB まで。送っていないバイト列のうち最後の改行までを 256 KB ごとに切り、1 行が 256 KB を超えるときはその行をバイトで切って複数のチャンクにする。中身は読まない。本文はテーブル `local` の項目に置く | — | — | `docs/design/remote.md` |
| チャンクのメタデータ | — | nd ランタイムがチャンクに付ける外側の情報。ラッパーの ID・役割・会話ログの ID と世代・開始オフセット・長さ・読んだ時刻・SHA-256・直前の 4 KB の SHA-256（`prev_tail_sha256`）。サーバーが見るのはメタデータと認可だけである | — | — | `docs/design/remote.md` |
