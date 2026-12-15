#!/bin/sh
# 開発コンテナを作り直すときに、コンテナの中の会話ログを退避して戻す。
#   save    作り直す前に、会話ログを tar にして標準出力へ書き出す
#   restore 作り直した後に、標準入力の tar を元の場所へ戻す
set -eu

case "${1:-}" in
save)
  set --
  if cd "$HOME/.claude" 2>/dev/null; then
    # 末尾の /. は、projects がリンクのときにリンク先の中身を入れるため
    if [ -d projects ]; then set -- projects/.; fi
    main=$(readlink -f projects || true)
    for p in ndf/accounts/*/projects; do
      [ -d "$p" ] || continue
      # ~/.claude/projects へのリンクなら、上で入れた会話ログと同じなので入れない
      [ "$(readlink -f "$p")" != "$main" ] || continue
      set -- "$@" "$p/."
    done
  fi
  # ユーザーの指定を誤ると別のホームを見るので、会話ログが 1 つも無いときは空の控えを作らずに止める
  if [ $# -eq 0 ] || [ -z "$(find "$@" -name '*.jsonl' | head -n 1)" ]; then
    echo "$HOME/.claude に会話ログがありません。Claude Code を動かすユーザーで実行しているかを確認してください" >&2
    exit 1
  fi
  tar -cf - "$@"
  ;;
restore)
  mkdir -p "$HOME/.claude"
  cd "$HOME/.claude"
  tar -xf -
  ;;
*)
  echo "引数に save か restore を指定してください" >&2
  exit 2
  ;;
esac
