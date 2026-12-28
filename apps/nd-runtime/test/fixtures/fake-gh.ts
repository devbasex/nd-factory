/**
 * session.sh を本物の git で打つテストの `gh`。GitHub の代わりに、`$ROOT/origin.git` の bare のリポジトリと、Pull Request を持つ `$ROOT/prs.json` を使う。
 * 1 件のテストで何十回も起こすので、起動の遅い Node.js でなく bash で書く
 *
 * 環境変数: NO_LOGIN（ログインが無い）・NO_PUSH（書けない）・VISIBILITY（公開の範囲。既定は private）・NO_CREATE（Pull Request を作れない）・
 * NO_MERGE（マージできない）・BEFORE_MERGE（マージの直前に打つコマンド）
 *
 * リポジトリごとの公開の範囲は `$ROOT/visibility.json`（`{ "所有者/名前": "public" }`）に置く。無い名前は VISIBILITY のとおりで、null なら読めない
 */
export const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
line="$*" target=\${2-} number=\${3-} jq=. state='' head='' base='' title='' body='' repo='' commit=''
while [ $# -gt 0 ]; do
  case $1 in
    --jq) jq=$2 ;; --state) state=$2 ;; --head) head=$2 ;; --base) base=$2 ;; --title) title=$2 ;; --body) body=$2 ;; --repo) repo=$2 ;; --match-head-commit) commit=$2 ;;
  esac
  shift
done
prs=$ROOT/prs.json
fail() { echo "$1" >&2; exit 1; }
save() { jq -c "$@" "$prs" > "$prs.new" && mv "$prs.new" "$prs"; }
case $line in
  'auth token'*) [ -z "\${NO_LOGIN-}" ] ;;
  'api user'*) jq -rn '{id: 7, login: "acme-dev", name: null} | '"$jq" ;;
  'api repos/'*)
    visibility=\${VISIBILITY-private}
    if [ -e "$ROOT/visibility.json" ]; then
      visibility=$(jq -r --arg repo "\${target#repos/}" --arg other "$visibility" 'if has($repo) then .[$repo] // "" else $other end' "$ROOT/visibility.json")
      if [ -z "$visibility" ] && [ "$jq" = .visibility ]; then echo '{"message":"Not Found"}'; fail 'HTTP 404'; fi
    fi
    jq -rn --arg no_push "\${NO_PUSH-}" --arg visibility "$visibility" '{permissions: {push: ($no_push == "")}, visibility: $visibility} | '"$jq"
    ;;
  'pr list'*) jq -r --arg state "$state" --arg head "$head" --arg base "$base" '[.[] | select(($state == "all" or .state == "OPEN") and ($head == "" or .headRefName == $head) and ($base == "" or .baseRefName == $base))] | '"$jq" "$prs" ;;
  'pr view'*) jq -r --arg number "$number" '.[] | select((.number | tostring) == $number) | '"$jq" "$prs" ;;
  'pr create'*)
    [ -z "\${NO_CREATE-}" ] || fail 'GraphQL: 作れません'
    number=$(jq '41 + length' "$prs")
    save --argjson number "$number" --arg head "$head" --arg base "$base" --arg title "$title" --arg body "$body" '. + [{number: $number, state: "OPEN", headRefName: $head, baseRefName: $base, isCrossRepository: false, title: $title, body: $body}]'
    echo "https://github.com/$repo/pull/$number"
    ;;
  'pr merge'*)
    if [ -n "\${BEFORE_MERGE-}" ]; then (cd "$ROOT" && bash -euc "$BEFORE_MERGE") > /dev/null; fi
    [ -z "\${NO_MERGE-}" ] || fail 'the base branch policy prohibits the merge'
    origin() { git -C "$ROOT/origin.git" -c user.name=x -c user.email=ops@example.com "$@" 2> /dev/null; }
    tip=$(origin rev-parse "$(jq -r --arg number "$number" '.[] | select((.number | tostring) == $number) | .headRefName' "$prs")")
    [ "$tip" = "$commit" ] || fail 'head branch was modified'
    tree=$(origin merge-tree --write-tree main "$tip") || fail 'Pull request is not mergeable: the merge commit cannot be cleanly created.'
    origin update-ref refs/heads/main "$(origin commit-tree "$tree" -p main -p "$tip" -m merge)"
    save --arg number "$number" 'map(if (.number | tostring) == $number then .state = "MERGED" else . end)'
    ;;
  *) exit 9 ;;
esac
`;
