# プロジェクトの設定の写し（docs/nd-factory/detail/session-claude.md の「プロジェクトの設定の写し」）。nd ランタイムが root で置き、値は入っていない
project=${ND_PROJECT:-/opt/nd-session/project.json}
# 写しにあるリポジトリ（主が先）。写しが無いか、テーマの相談なら何も出さない。$1 が sub ならサブリポジトリだけ、main なら主リポジトリだけ
project_repos() {
  [ -s "$project" ] || return 0
  jq -r --arg only "${1-}" 'select(.consultation == false) | .repositories[] | select($only == "" or .primary == ($only == "main")) | .github_repo' "$project" 2> /dev/null || true
}
