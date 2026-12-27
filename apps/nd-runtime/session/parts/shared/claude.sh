# 入口を置き換える前の claude へのリンク
claude_real=${ND_CLAUDE_REAL:-/opt/nd-session/claude}

# このディレクトリを信頼するかの問いで止めない（始めたのは、持ち主が選んだリポジトリ）。.claude.json はほかのセッションと共有するので、
# Claude Code と同じ排他（<実パス>.lock のディレクトリ）を取ってから書く
trust() {
  local file lock=
  file=$(realpath "$HOME/.claude.json")
  jq -e --arg d "$1" '.projects[$d].hasTrustDialogAccepted == true' "$file" > /dev/null 2>&1 && return
  for _ in $(seq 60); do
    if mkdir "$file.lock" 2> /dev/null; then lock=1 && break; fi
    sleep 0.2
  done
  [ -n "$lock" ] || fail 14 "Claude Code の設定のファイルがほかのセッションに使われています"
  jq --arg d "$1" '.projects[$d].hasTrustDialogAccepted = true' "$file" > "$file.nd" && chmod 600 "$file.nd" && mv "$file.nd" "$file" || { rmdir "$file.lock"; fail 14 "Claude Code の設定のファイルを書けません"; }
  rmdir "$file.lock"
}
