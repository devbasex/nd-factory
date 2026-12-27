# root の一時のコンテナで、ボリュームの中の置き場を作る。置き場ごとに別々にマウントするので、先に要る
init | auth-init)
  install -d -m 700 -o node -g node /auth/claude-accounts /auth/claude-shared /auth/gh /auth/codex /auth/kiro
  # 初回の案内で止めない
  [ -s /auth/claude-shared/claude.json ] || {
    echo '{"hasCompletedOnboarding":true}' > /auth/claude-shared/claude.json.new
    chmod 600 /auth/claude-shared/claude.json.new && chown node:node /auth/claude-shared/claude.json.new
    mv /auth/claude-shared/claude.json.new /auth/claude-shared/claude.json
  }
  [ "$1" = init ] || exit 0
  id=$2
  chmod 1777 "$relay"
  install -d -m 700 -o node -g node "$relay/$id"
  ;;
