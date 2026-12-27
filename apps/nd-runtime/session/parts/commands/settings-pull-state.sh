# リポジトリ $2 の Pull Request $3 が、開いているか・マージしたか・閉じたか
settings-pull-state)
  state=$(gh pr view "$3" --repo "$2" --json state --jq '.state | ascii_downcase' 2>&1) || fail 1 "$state"
  jq -cn --arg state "$state" --argjson number "$3" '{state: $state, number: $number, conflicts: []}'
  ;;
