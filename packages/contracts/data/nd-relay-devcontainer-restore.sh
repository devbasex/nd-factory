(
  set -eu
  backup="$HOME/nd-relay-logs-dev.tar"
  logs=$(cat nd-relay-logs.sh)
  docker exec -i --user vscode dev sh -c "$logs" sh restore < "$backup"
  docker exec -i --user vscode dev sh -s < nd-relay-container-setup.sh
  echo "会話ログを復元しました。退避ファイルは $backup にあります"
)
