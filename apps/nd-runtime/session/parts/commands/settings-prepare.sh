# プロジェクトに足したリポジトリ $2 の既定のブランチに .ndf/ が無ければ、NDF に調べさせて作った設定を足す Pull Request をブランチ $3 で出す
# （docs/nd-factory/detail/ndf-settings.md の「.ndf/ の用意」）。.ndf/ があれば、古くても触れない。測った値は、Pull Request の文にも出力にも書かない
settings-prepare)
  repo=$2 own=$3 temporary=$(mktemp -d)
  tree=$temporary/repo
  project() { out=$(cd "$tree" && ndf project "$@" < /dev/null 2> /dev/null | tail -n 1) || fail 21 "$(jq -r '.cause.detail // .summary // empty' <<< "$out" 2> /dev/null || true)"; }
  must_be_writable "$repo"
  answer_made "$repo" "$own"
  opened=$(opened_pull "$repo" nd-factory/ndf-prepare-) || fail 22 "$opened"
  [ -z "$opened" ] || pull_answer open "${opened%% *}"
  GIT_LFS_SKIP_SMUDGE=1 quiet_git clone -q --depth 1 --no-tags -c core.symlinks=false -- "https://github.com/$repo.git" "$tree" >&2 || fail 12 "git clone が失敗しました"
  quiet_git -C "$tree" rev-parse -q --verify HEAD > /dev/null || fail 12 "$repo にコミットがありません"
  [ -z "$(quiet_git -C "$tree" ls-tree HEAD -- .ndf)" ] || pull_answer unchanged
  base=$(quiet_git -C "$tree" symbolic-ref --short HEAD)
  # push した後、Pull Request を作る前に落ちていれば、そのブランチを続ける
  if [ -z "$(quiet_git -C "$tree" ls-remote --heads origin "refs/heads/$own")" ]; then
    project measure --out "$temporary/measured.json"
    project write --measure "$temporary/measured.json"
    stage_ndf "$tree"
    ! quiet_git -C "$tree" diff --cached --quiet || fail 21 ".ndf/ が .gitignore の対象です"
    commit_ndf "$tree" "NDF の設定を足す" "nd-factory のプロジェクトに足したリポジトリに .ndf/ が無いため"
    push_to "$tree" HEAD "$own" 20
  fi
  create_pull "$repo" "$own" "$base" "NDF の設定（.ndf/）を足す" "nd-factory のプロジェクトに足したこのリポジトリに \`.ndf/\` が無いので、NDF がリポジトリを調べて作った設定を足します。

- 足すのは \`.ndf/\` の下だけです。マージすると、NDF がこの設定を読みます
- 調べただけでは決められない項目は \`unknown\` にしてあります。NDF を使い始めると、開発の工程の中で決まります
- 要らなければ、マージせずに閉じてください。閉じても、nd-factory はこのプロジェクトのために出し直しません"
  ;;
