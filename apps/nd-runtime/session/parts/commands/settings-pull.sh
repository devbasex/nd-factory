# ---- ndf設定のリポジトリの変更（docs/nd-factory/detail/ndf-settings.md の「リポジトリの変更」）。GitHub のログインだけをマウントした一時のコンテナで打ち、
# セッションの作業場所には触れない。答えは標準出力の最後の 1 行の JSON {state, number, conflicts} ----

# 標準入力 {changes, dockerfile} を、リポジトリ $2 の .ndf/ だけを変える Pull Request にする。changes は変更の一覧 [{key, value, expected}]（値は JSON の文字列。value が null なら削除）。
# dockerfile はプロジェクトの Dockerfile の変更 {content, expected}（content が null なら消す。expected は見ていた中身の SHA-256 で、無いと見ていたら null）で、変えなければ無い。
# 前の版の変更の一覧だけ（配列）も受ける。
# nd-factory の開いている Pull Request があればそのブランチに足し、無ければブランチ $3 で作る。$3 は変更ごとに決まるので、途中で落ちて打ち直しても増えない
settings-pull)
  repo=$2 own=$3 number='' branch='' out=''
  given=$(cat) tree=$(mktemp -d)/repo
  changes=$(jq -c 'if type == "array" then . else .changes end' <<< "$given")
  dockerfile=$(jq -c 'if type == "array" then null else .dockerfile // null end' <<< "$given")
  dockerfile_path=.ndf/session.Dockerfile
  must_be_writable "$repo"
  answer_made "$repo" "$own"
  opened=$(opened_pull "$repo" nd-factory/ndf-settings-) || fail 22 "$opened"
  if [ -n "$opened" ]; then
    number=${opened%% *} branch=${opened#* }
    checkout "$branch"
  else
    checkout_base
    continue_own
  fi
  settings list --scope repo
  # 望む値と違うものだけを書く。フロントで見ていた値と違うものが 1 つでもあれば、何も書かない
  judged=$(jq -c --argjson changes "$changes" '
    def same($a; $b): if $a == null or $b == null then $a == $b else ($a | fromjson) == ($b | fromjson) end;
    (reduce (.items[] | select(.kind == "setting")) as $i ({}; .[$i.key] = ($i.value | tojson))) as $now
    | [$changes[] | .now = $now[.key] | select(same(.now; .value) | not)]
    | {write: ., conflicts: [.[] | select(same(.now; .expected) | not) | {key, current: .now}]}' <<< "$out")
  # プロジェクトの Dockerfile も同じく、望む中身と違い、見ていた中身とも違えば何も書かない。git の種類が普通のファイルでなければ（シンボリックリンクなど）、無いものとする
  write_dockerfile=false dockerfile_conflict=null
  if [ "$dockerfile" != null ]; then
    now=null wanted=null
    if [ "$(quiet_git -C "$tree" ls-files -s -- "$dockerfile_path" | cut -c1-3)" = 100 ]; then now=$(sha256sum < "$tree/$dockerfile_path" | cut -d ' ' -f 1); fi
    if [ "$(jq '.content == null' <<< "$dockerfile")" = false ]; then wanted=$(jq -j .content <<< "$dockerfile" | sha256sum | cut -d ' ' -f 1); fi
    if [ "$now" != "$wanted" ]; then
      if [ "$now" = "$(jq -r '.expected // "null"' <<< "$dockerfile")" ]; then
        write_dockerfile=true
      elif [ "$now" = null ]; then
        dockerfile_conflict='{"current":null}'
      else
        dockerfile_conflict=$(jq -Rsc '{current: .}' < "$tree/$dockerfile_path")
      fi
    fi
  fi
  [ "$(jq '.conflicts | length' <<< "$judged")" = 0 ] && [ "$dockerfile_conflict" = null ] || pull_answer conflict '' "$(jq -c .conflicts <<< "$judged")" "$dockerfile_conflict"
  while IFS= read -r change; do
    key=$(jq -r .key <<< "$change")
    if [ "$(jq '.value == null' <<< "$change")" = true ]; then
      settings unset --scope repo --by nd-factory -- "$key"
    else
      # 文字列はそのまま、ほかは JSON で渡す。末尾の改行を落とさない
      value=$(jq -j '.value | fromjson | if type == "string" then . else tojson end' <<< "$change"; printf x)
      settings set --scope repo --by nd-factory -- "$key" "${value%x}"
    fi
  done < <(jq -c '.write[]' <<< "$judged")
  if [ "$write_dockerfile" = true ]; then
    rm -f "$tree/$dockerfile_path"
    if [ "$(jq '.content == null' <<< "$dockerfile")" = false ]; then
      mkdir -p "$tree/.ndf"
      jq -j .content <<< "$dockerfile" > "$tree/$dockerfile_path"
    fi
  fi
  stage_ndf "$tree"
  if ! quiet_git -C "$tree" diff --cached --quiet; then
    commit_ndf "$tree" "ndf設定を変更する" "$(jq -r --argjson file "$write_dockerfile" --arg path "$dockerfile_path" --argjson dockerfile "$dockerfile" '(.write[] | "- " + .key + (if .value == null then "（削除）" else "" end)), (select($file) | "- " + $path + (if $dockerfile.content == null then "（削除）" else "" end))' <<< "$judged")"
    push_to "$tree" HEAD "${branch:-$own}" 20
  elif [ -z "$branch" ]; then
    pull_answer unchanged
  fi
  [ -z "$number" ] || answer_opened "$number"
  create_pull "$repo" "$own" "$base" "ndf設定を変更する" "$(jq -r --argjson dockerfile "$dockerfile" --arg path "$dockerfile_path" '"nd-factory のフロントの ndf設定で変えた、リポジトリの設定です。マージすると効きます。\n\n変えたキーとファイル:\n\n" + ([(.[] | "- `" + .key + "`" + (if .value == null then "（削除）" else "" end)), ($dockerfile | select(. != null) | "- `" + $path + "`" + (if .content == null then "（削除）" else "（プロジェクトのイメージ。新しいセッションと次の再開から効きます）" end))] | join("\n"))' <<< "$changes")"
  ;;
