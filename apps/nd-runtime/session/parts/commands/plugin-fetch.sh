# リポジトリ $2 のコミット $4 から、フォルダ $3（根は空）の中身と、そこまでのフォルダの一覧だけを、本人の GitHub のログインで取得し、Git の pack を base64 で出す。
# pack は $5 バイトまで。中の利用者が打つので、中身が選んだ SHA のものかは、root で置く plugin-place が確かめる
plugin-fetch)
  store=$(mktemp -d)
  trap 'rm -rf "$store"' EXIT
  export GIT_TERMINAL_PROMPT=0
  git init -q --bare "$store/git"
  cd "$store/git"
  git remote add origin "https://github.com/$2.git"
  timeout 120 git fetch -q --depth 1 --no-tags --filter=blob:none origin "$4" >&2 || fail 1 "プラグインのコミットを取得できません"
  {
    echo "$4"
    git rev-parse --verify "$4^{tree}"
    folder=''
    IFS=/ read -ra names <<< "$3"
    for name in "${names[@]}"; do
      folder=${folder:+$folder/}$name
      git rev-parse --verify "$4:$folder"
    done
    git ls-tree -r -t "$4:$3" | awk '$2 != "commit" { print $3 }'
  } > "$store/objects" || fail 1 "プラグインのフォルダがありません"
  timeout 120 git pack-objects -q --stdout < "$store/objects" > "$store/pack" || fail 1 "プラグインの中身を取得できません"
  [ "$(stat -c %s "$store/pack")" -le "$5" ] || fail 1 "プラグインが大きすぎます"
  base64 -w 0 "$store/pack"
  ;;
