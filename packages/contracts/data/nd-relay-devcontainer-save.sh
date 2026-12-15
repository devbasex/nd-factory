(
  set -eu
  umask 077
  backup="$HOME/nd-relay-logs-dev.tar"
  logs=$(cat nd-relay-logs.sh)
  if [ -e "$backup" ]; then
    echo "前回の控え $backup が残っています。会話ログを戻し終えていれば消し、まだなら別の名前に変更して残してから、もう一度実行してください" >&2
    exit 1
  fi
  docker exec --user vscode dev sh -c "$logs" sh save > "$backup.part"
  tar -tf "$backup.part" > /dev/null
  mv "$backup.part" "$backup"
  echo "会話ログを $backup に退避しました。開発コンテナを再作成できます"
)
