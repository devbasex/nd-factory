# root で打つ。`claude` の入口を、下の `claude` の手順を通すものに置き換える。中継は最初の起動の引数を覚えて使い回すので、
# 中継の外で差し替えないと、会話が切り替わっても案内が古いまま残る（#1099）。イメージが置いた入口はリンクなので、リンクのときだけ元の場所を控える
claude-entry)
  entry=${ND_CLAUDE_ENTRY:-/usr/local/bin/claude}
  [ ! -L "$entry" ] || ln -sfn "$(readlink -f "$entry")" "$claude_real"
  # clis.sh が最新にした本体があれば、それを本物にする。npm で入れていた前のイメージのコンテナは、入口がもうリンクでなく、古い本体を指したまま残る（#1363）
  native=${ND_CLAUDE_BIN:-/usr/local/lib/claude/claude}
  [ ! -x "$native" ] || ln -sfn "$native" "$claude_real"
  [ -x "$claude_real" ] || fail 1 "claude がありません"
  cat > "$entry.new" << 'EOF'
#!/bin/sh
exec bash "${ND_SCRIPT:-/opt/nd-session/session.sh}" claude "$0" "$@"
EOF
  chmod 755 "$entry.new" && mv -f "$entry.new" "$entry"
  ;;
