# Redmine の対象のチケットの抽出条件を決める走査（docs/nd-factory/redmine-target.md）を 1 回行った印
ticket_scanned=$work/.nd/ticket-scanned
# 主リポジトリの clone。チケットの管理先が Redmine でなければ（設定が無い・読めない・写しが無いときも）何も出さない
redmine_dir() {
  local main dir
  read -r main < <(project_repos) || return 0
  dir=$(clone_dir "$main")
  ! jq -e '.issues.primary == "redmine"' "$dir/.ndf/project.json" > /dev/null 2>&1 || echo "$dir"
}
# $1 の clone の設定に、抽出条件があるか
has_ticket_filter() { jq -e '.issues.redmine.filter != null' "$1/.ndf/project.json" > /dev/null 2>&1; }
# 走査に足りないものを 1 行に 1 つ出す。資格情報は、redmine-cli と同じく環境変数か `redmine auth login` の保存先から探す。正しいかは走査が確かめる
ticket_scan_lacks() {
  command -v redmine > /dev/null || echo 'redmine-cli（redmine コマンド）'
  [ ! -s "$HOME/.redmine-cli.yaml" ] || return 0
  [ -n "${REDMINE_SERVER-}" ] || echo 'Redmine の URL（シークレットの REDMINE_SERVER か REDMINE_URL）'
  [ -n "${REDMINE_API_KEY-}${REDMINE_PASSWORD-}" ] || echo 'Redmine の API アクセスキー（シークレットの REDMINE_API_KEY）'
}
