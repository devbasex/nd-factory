# `nd-ticket-scan [--once] [--replace] [--pick <名前>]`。主リポジトリの、Redmine の対象のチケットの抽出条件を走査して決め、.ndf/project.json に書く。
# 決め方・今の条件との違い・質問は NDF（`ndf tickets scan`）が持つ。管理先が Redmine でなければ何も出さず、足りないものがあれば走査せずに出す。
# --once は初めの走査で、抽出条件があるか、1 回行っていれば何もしない
ticket-scan)
  shift
  dir=$(redmine_dir)
  [ -n "$dir" ] || exit 0
  if [ "${1-}" = --once ]; then
    shift
    ! has_ticket_filter "$dir" && [ ! -e "$ticket_scanned" ] || exit 0
    : > "$ticket_scanned"
  fi
  # シークレットの登録のページは URL を REDMINE_URL の名前で登録し、redmine-cli は REDMINE_SERVER だけを読む
  if [ -z "${REDMINE_SERVER-}" ] && [ -n "${REDMINE_URL-}" ] && [ ! -s "$HOME/.redmine-cli.yaml" ]; then
    export REDMINE_SERVER=$REDMINE_URL
    echo '計画と棚卸しでも Redmine を読むには、REDMINE_URL と同じ値を、シークレットの REDMINE_SERVER の名前でも登録してください' >&2
  fi
  lacks=$(ticket_scan_lacks)
  [ -z "$lacks" ] || fail 1 "Redmine を走査していません。足りないもの: ${lacks//$'\n'/、}"
  cd "$dir"
  exec ndf tickets scan --write "$@"
  ;;
