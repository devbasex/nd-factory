# メインのリポジトリ $2 の queue.sub_patrols に、値の無いサブリポジトリ（$3 から後）の「巡回しない」を足す Pull Request を作る（docs/nd-factory/detail/ndf-settings.md の「値の無いサブリポジトリ」）。
# 宛て先か、nd-factory の開いている Pull Request に値があれば、だれが書いたものでも書き換えない。ndf設定の変更と同じ Pull Request に足し、同じキーを変える Pull Request を並べない。
# ブランチはサブリポジトリごとに決まるので、そのブランチの Pull Request が前にあれば、閉じられていても作り直さない
sub-patrols-pull)
  repo=$2 number='' branch='' own='' out='' tree=$(mktemp -d)/repo wanted=()
  # tree の queue.sub_patrols（無ければ null）
  written() { settings list --scope repo; jq -c '[.items[] | select(.kind == "setting" and .key == "queue.sub_patrols") | .value][0]' <<< "$out"; }
  must_be_writable "$repo"
  checkout_base
  missing=$(written) || fail 21 "$repo の ndf設定を読めません"
  missing=$(printf '%s\n' "${@:3}" | without_patrol "$missing")
  [ -n "$missing" ] || pull_answer unchanged
  opened=$(opened_pull "$repo" nd-factory/ndf-settings-) || fail 22 "$opened"
  if [ -n "$opened" ]; then
    number=${opened%% *} branch=${opened#* }
    checkout "$branch"
    missing=$(written) || fail 21 "$repo の ndf設定を読めません"
    missing=$(printf '%s\n' "${@:3}" | without_patrol "$missing")
    [ -n "$missing" ] || pull_answer open "$number"
  fi
  while IFS= read -r sub; do
    name=nd-factory/ndf-settings-sub-$(printf %s "${sub,,}" | sha256sum | cut -c1-12)
    made=$(gh pr list --repo "$repo" --head "$name" --state all --json number,isCrossRepository --jq '[.[] | select(.isCrossRepository | not)][0].number // empty' 2>&1) || fail 22 "$made"
    if [ -n "$made" ]; then past=$made; else wanted+=("$sub") own=${own:-$name}; fi
  done <<< "$missing"
  [ "${#wanted[@]}" -gt 0 ] || pull_answer unchanged "$past"
  [ -n "$branch" ] || continue_own
  values=$(written) || fail 21 "$repo の ndf設定を読めません"
  adding=$(printf '%s\n' "${wanted[@]}" | without_patrol "$values")
  if [ -n "$adding" ]; then
    settings set --scope repo --by nd-factory -- queue.sub_patrols "$(jq -Rnc --argjson values "$values" 'reduce inputs as $sub ($values // {}; .[$sub] = {})' <<< "$adding")"
    stage_ndf "$tree"
    commit_ndf "$tree" "サブリポジトリを「巡回しない」にする" "${adding//$'\n'/, }"
    push_to "$tree" HEAD "${branch:-$own}" 20
  fi
  [ -z "$number" ] || answer_opened "$number"
  create_pull "$repo" "$own" "$base" "サブリポジトリを「巡回しない」にする" "巡回をまだ選んでいないサブリポジトリの値（\`queue.sub_patrols\`）を、nd-factory が自動で「巡回しない」にする Pull Request です。

$(printf -- '- `%s`\n' "${wanted[@]}")

マージすると、nd-factory がこのサブリポジトリを開発の計画に加えます。マージするまでは加えません。巡回させるときは、値を書き換えてからマージしてください。"
  ;;
