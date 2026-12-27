# 認証ボリュームに認証情報があるか。設定のディレクトリには、CLI が版や状態を答えるだけでもファイルを作るので、空かどうかでは見分けない
has_auth() {
  case "$1" in
  github) grep -qs '^github\.com:' "$HOME/.config/gh/hosts.yml" ;;
  codex) [ -s "$HOME/.codex/auth.json" ] ;;
  kiro) [ -s "$kiro_db" ] && python3 -c 'import sqlite3, sys; sys.exit(sqlite3.connect(sys.argv[1], timeout=10).execute("SELECT count(*) FROM auth_kv WHERE key LIKE ?", ("%:token",)).fetchone()[0] == 0)' "$kiro_db" 2> /dev/null ;;
  # 削除の途中で落ちると、登録の残りが .removing にある
  claude) [ -e "$accounts_dir/$2/account.json" ] || compgen -G "$accounts_dir/.removing/$2/*" > /dev/null ;;
  esac
}
# GitHub のログインに、CI の定義（.github/workflows/）を変える権限 workflow が無いか。権限の一覧を読めないときと、一覧の無い token では、無いとは言わない
lacks_workflow() {
  local scopes
  scopes=$(timeout 30 gh api --hostname github.com --include user 2> /dev/null | tr -d '\r' | grep -i '^x-oauth-scopes:' | cut -d: -f2- | tr -d ' ') || return 1
  [ -n "$scopes" ] && [[ ",$scopes," != *,workflow,* ]]
}
kiro_db="${HOME-}/.local/share/kiro-cli/data.sqlite3"
accounts_dir="${HOME-}/.claude/ndf/accounts"
