# エディターのファイルの操作（docs/nd-factory/detail/session-editor-files.md）。nd ランタイムがエディターの接続ごとに
# docker exec -i で 1 本だけ打ち、主リポジトリ $2 の作業場所と、プロジェクトの設定の写しにあるサブリポジトリの clone の、一覧・読む・書く・検索・変わった知らせを、標準入出力の 1 行 1 つの JSON でやり取りする。
editor-files)
  run_runtime editor-files "$(clone_dir "${2:?}")"
  ;;
