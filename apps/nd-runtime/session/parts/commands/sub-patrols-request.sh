# 上の手順を打ち、作れたか前にあった Pull Request の番号を、値を待つ印に残す。hold_subs が裏で打つ。作れなければ番号の無いまま残り、次に見直すときに試し直す。
# 非公開のリポジトリの名前を公開しないよう、名前を書いてよいサブリポジトリだけを上の手順に渡す。上の手順は、渡された名前を設定・コミット・Pull Request に書いて push する
sub-patrols-request)
  exec 2> "$work/.nd/sub-patrols.log"
  nameable=$(nameable_subs "${@:2}")
  [ -n "$nameable" ] || exit 0
  mapfile -t subs <<< "$nameable"
  answer=$(bash "$0" sub-patrols-pull "$2" "${subs[@]}" | tail -n 1) || exit 0
  number=$(jq -r '.number // empty' <<< "$answer")
  [ -n "$number" ] || exit 0
  for sub in "${subs[@]}"; do
    mark=$(awaiting_mark "$sub")
    [ ! -e "$mark" ] || echo "$number" > "$mark"
  done
  ;;
