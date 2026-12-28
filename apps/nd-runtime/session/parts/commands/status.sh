# 認証ボリュームだけをマウントした一時のコンテナで、NDF の認証の状態を JSON で出す。token は外へ出さない。
# Claude アカウントは ndf relay account list の oauth と API キーの行を、並びを保ち、フロントに出す項目だけにして出す（#1238）
status)
  state() { if has_auth "$1"; then if "${@:2}" > /dev/null 2>&1; then echo ready; else echo relogin; fi; else echo unset; fi; }
  # Kiro の本体は初めて使うときに入るので、状態の確かめでは取らない。入っていなければ（入口が 69）、ログインの記録だけで済んだとみなす
  kiro_whoami() {
    local code=0
    kiro-cli whoami || code=$?
    [ "$code" = 0 ] || [ "$code" = 69 ]
  }
  accounts=$(ndf relay account list 2> /dev/null || echo '{"items":[]}')
  github=$(state github gh auth token --hostname github.com)
  workflow_missing=false
  if [ "$github" = ready ] && lacks_workflow; then workflow_missing=true; fi
  jq -n --arg github "$github" --argjson workflow_missing "$workflow_missing" \
    --arg codex "$(state codex codex login status)" \
    --arg kiro "$(state kiro kiro_whoami)" \
    --argjson accounts "$accounts" \
    '{github: $github, github_workflow_missing: $workflow_missing, codex: $codex, kiro: $kiro, accounts: [$accounts.items[]? | select(.kind | IN("oauth", "api_key")) | {name, kind, email, org_name, state, percent, five_hour, seven_day, five_hour_resets_at, seven_day_resets_at, pinned, fetched_at, error}]}'
  ;;
