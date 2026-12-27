# ---- プロジェクトの Dockerfile（docs/nd-factory/detail/project-images.md の「プロジェクトのイメージ」）。GitHub のログインだけをマウントした一時のコンテナで打つ ----

# リポジトリ $2 の宛て先のブランチ（.ndf/ の project.branch_strategy の branches.base。無ければ既定のブランチ）の .ndf/session.Dockerfile を読む。
# 開いた Pull Request のブランチとフォークのものは読まない。答えは標準出力の最後の 1 行の JSON {commit, dockerfile}（無ければ dockerfile は null）
project-dockerfile)
  repo=$2 tree=$(mktemp -d)/repo
  ndf_checkout "$repo" "$tree" ''
  if [ -d "$tree/.ndf" ]; then
    default=$(quiet_git -C "$tree" symbolic-ref --short HEAD)
    listed=$(cd "$tree" && ndf settings list --scope repo < /dev/null | tail -n 1) || fail 21 "ndf設定を読めません"
    base=$(jq -r "$branch_base_jq" <<< "$listed")
    [ -z "$base" ] || [ "$base" = "$default" ] || ndf_checkout "$repo" "$tree" "$base"
  fi
  file="$tree/.ndf/session.Dockerfile" commit=$(quiet_git -C "$tree" rev-parse HEAD)
  # シンボリックリンク（git の種類 120000）は、張らずに取り出したリンク先の名前を読むことになるので、無いものとする
  if [ "$(quiet_git -C "$tree" ls-files -s -- .ndf/session.Dockerfile | cut -c1-3)" = 100 ]; then
    jq -cn --arg commit "$commit" --rawfile dockerfile "$file" '$ARGS.named'
  else
    jq -cn --arg commit "$commit" '{commit: $commit, dockerfile: null}'
  fi
  ;;
