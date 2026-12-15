(
  set -eu
  umask 077
  backup="$HOME/nd-relay-logs-dev.tar"
  logs=$(cat nd-relay-logs.sh)
  if [ -e "$backup" ]; then
    echo "前回の退避ファイル $backup が残っています。会話ログを復元済みなら削除し、まだなら別の名前に変更してから、もう一度実行してください" >&2
    exit 1
  fi
  old=$(docker compose ps -aq dev)
  if [ -n "$old" ]; then
    docker compose start dev
    docker compose exec -T dev sh -c "$logs" sh save < /dev/null > "$backup.part"
    tar -tf "$backup.part" > /dev/null
    mv "$backup.part" "$backup"
  fi
  docker compose up -d dev
  if [ -n "$old" ]; then
    docker compose exec -T dev sh -c "$logs" sh restore < "$backup"
    echo "会話ログを復元しました。退避ファイルは $backup にあります"
  fi
  docker compose exec -T dev sh -s < nd-relay-container-setup.sh
  docker compose exec dev bash
)
