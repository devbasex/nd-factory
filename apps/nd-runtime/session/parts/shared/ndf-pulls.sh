# リポジトリ $1 の GitHub のブランチ $3（空なら既定のブランチ）の .ndf/ だけを $2 へ取り出す。シンボリックリンクは張らない
ndf_checkout() {
  rm -rf "$2"
  git clone -q --depth 1 --no-tags --no-checkout -c core.symlinks=false ${3:+--branch "$3"} -- "https://github.com/$1.git" "$2" >&2 || fail 12 "git clone が失敗しました"
  { quiet_git -C "$2" sparse-checkout set --no-cone /.ndf/ && quiet_git -C "$2" checkout -q; } >&2 || fail 12 "git checkout が失敗しました"
}
# `ndf settings list --scope repo` の答えから、宛て先のブランチ（project.branch_strategy の branches.base）を引く。無ければ空
branch_base_jq='[.items[] | select(.key == "project.branch_strategy") | .value.branches.base? | strings][0] // empty'

# ---- settings-pull と settings-prepare に共通の部品 ----

# 答えの JSON を出して終える。$4 は、宛て先の Dockerfile が見ていた中身と違ったときの {current}
pull_answer() { jq -cn --arg state "$1" --argjson number "${2:-null}" --argjson conflicts "${3:-[]}" --argjson dockerfile_conflict "${4:-null}" '$ARGS.named | if .dockerfile_conflict == null then del(.dockerfile_conflict) else . end' && exit 0; }
# リポジトリ $1 のブランチ $2 の Pull Request を前に打ったときに作り終えていれば、その状態を答えて終える
answer_made() {
  local made
  made=$(gh pr list --repo "$1" --head "$2" --state all --json number,state,isCrossRepository --jq '[.[] | select(.isCrossRepository | not)][0] // empty | "\(.state | ascii_downcase) \(.number)"' 2>&1) || fail 22 "$made"
  [ -z "$made" ] || pull_answer "${made% *}" "${made#* }"
}
# リポジトリ $1 の、名前が $2 で始まるブランチの開いている Pull Request のうち最も新しいもの（番号とブランチ）。フォークのものは除く
opened_pull() { gh pr list --repo "$1" --state open --limit 1000 --json number,headRefName,isCrossRepository --jq "[.[] | select((.isCrossRepository | not) and (.headRefName | startswith(\"$2\")))] | max_by(.number) // empty | \"\\(.number) \\(.headRefName)\"" 2>&1; }
# 呼ぶ側の repo のブランチ $1（空なら既定のブランチ）を tree へ取り出す
checkout() { ndf_checkout "$repo" "$tree" "$1"; }
# tree で ndf settings を打ち、答えの JSON を out に入れる
settings() { out=$(cd "$tree" && ndf settings "$@" < /dev/null | tail -n 1) || fail 21 "$(jq -r '.cause.detail // .summary // empty' <<< "$out" 2> /dev/null || true)"; }
# 宛て先のブランチの名前を base に入れ、tree へ取り出す
checkout_base() {
  local default configured
  checkout ''
  default=$(quiet_git -C "$tree" symbolic-ref --short HEAD)
  settings list --scope repo
  configured=$(jq -r "$branch_base_jq" <<< "$out")
  base=${configured:-$default}
  [ "$base" = "$default" ] || checkout "$base"
}
# push した後、Pull Request を作る前に落ちていれば、そのブランチ own を続ける
continue_own() {
  [ -n "$(quiet_git -C "$tree" ls-remote --heads origin "refs/heads/$own")" ] || return 0
  branch=$own
  checkout "$own"
}
# 足している間に Pull Request $1 がマージされたか閉じられていたら、次に打ったときに新しく作る
answer_opened() {
  [ "$(gh pr view "$1" --repo "$repo" --json state --jq .state 2> /dev/null)" = OPEN ] || fail 19 "Pull Request #$1 が開いていません"
  pull_answer open "$1"
}
# .ndf/ の変更だけをステージする。外のファイルが変わっていれば止める
stage_ndf() {
  ! quiet_git -C "$1" status --porcelain --untracked-files=all | cut -c4- | grep -v '^"\{0,1\}\.ndf/' >&2 || fail 21 ".ndf/ の外のファイルが変わりました"
  if [ -d "$1/.ndf" ]; then quiet_git -C "$1" add -A -- .ndf >&2 || fail 21 ".ndf/ をコミットできません"; fi
}
# ステージした変更を、GitHub の利用者の名前でコミットする。$2 は題、$3 は本文
commit_ndf() {
  local who
  who=$(identity) || fail 10 "GitHub の利用者を読めません"
  quiet_git -C "$1" -c "user.name=${who%%$'\t'*}" -c "user.email=${who#*$'\t'}" commit -q -m "$2" -m "$3" >&2 || fail 1 "git commit が失敗しました"
}
# リポジトリ $1 のブランチ $2 から $3 への Pull Request を題 $4・本文 $5 で作り、番号を答えて終える
create_pull() {
  local url
  url=$(gh pr create --repo "$1" --head "$2" --base "$3" --title "$4" --body "$5" 2>&1 | tail -n 1) || fail 22 "$url"
  [[ "${url##*/}" =~ ^[0-9]+$ ]] || fail 22 "$url"
  pull_answer open "${url##*/}"
}
