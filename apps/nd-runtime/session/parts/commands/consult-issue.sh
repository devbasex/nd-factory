# 人が読んだ文（標準入力の JSON。{issues: [{title, body}], mvv: {title, body} | null}）を、リポジトリ $2 の Issue にする（docs/nd-factory/detail/work-repository.md の
# 「既存のプロジェクトへ伝える」）。$3 は、人が読んだときの公開の範囲（private か public）で、今の値と違えば作らない。方針の見直し（mvv）を先に作り、ほかの本文の
# {mvv_issue} をその番号に替える。替えるのは番号だけである。作るたびに「issue: <URL>」を出す。作り始めた後の失敗は、4xx なら 1、ほかは作ったかを確かめられないので 22
consult-issue)
  texts=$(cat)
  visibility=$(gh api "repos/$2" --jq .visibility 2>&1) || { case "$visibility" in *"HTTP 401"*) fail 10 "$visibility" ;; *) fail 1 "$visibility" ;; esac; }
  case "$3:$visibility" in private:private | public:public | public:internal) ;; *) fail 21 "$2 の公開の範囲が、読んだときと違います（$visibility）" ;; esac
  # 計画の対象は本人が担当者の Issue なので、本人を担当者に付ける（#2235）。本人を読めなければ、付けずに作る
  assignees=$(gh api user --jq '{assignees: [.login]}' 2> /dev/null | jq -ce 'select(.assignees[0] | strings | length > 0)' 2> /dev/null) || assignees='{}'
  create_issue() {
    local url
    url=$(jq -c --argjson assignees "$assignees" '. + $assignees' | gh api "repos/$2/issues" --method POST --input - --jq .html_url 2>&1) || { case "$url" in *"HTTP 4"*) fail 1 "$url" ;; *) fail 22 "$url" ;; esac; }
    echo "issue: $url"
  }
  number=
  if [ "$(jq -r '.mvv != null' <<< "$texts")" = true ]; then
    url=$(jq -c '.mvv | {title, body}' <<< "$texts" | create_issue "$1" "$2") || exit $?
    echo "$url"
    number=${url##*/}
  fi
  for k in $(seq 0 $(($(jq '.issues | length' <<< "$texts") - 1))); do
    jq -c --argjson k "$k" --arg n "$number" '.issues[$k] | {title, body: (if $n == "" then .body else (.body | split("{mvv_issue}") | join($n)) end)}' <<< "$texts" | create_issue "$1" "$2"
  done
  ;;
