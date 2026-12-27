# ndf relay handoff の結果（標準入力。いくつ並んでもよい）から、支度の残りへ足す JSON を 1 行で出す。引継ぎ文書を直した会話は、切り替わらなくても（done が偽で handoff がある）済んだとする
handoff_left() {
  jq -cse 'select(length > 0 and all(.[]; .items | type == "array")) | [.[].items[] | select(.done != true and (.handoff // "") == "") | .name | strings | select(test("^[A-Za-z0-9_.-]{1,100}$"))] | unique | .[:32] | if length == 0 then {} else {handoff_missed: .} end' 2> /dev/null \
    || echo '{"handoff_skipped":"failed"}'
}
# 止める前の支度の引継ぎ（docs/nd-factory/detail/session-restarts.md の「できている支度」）。動いているすべての対話の会話に、会話を切り替えずに
# 引継ぎ文書を今の状態に直させ（ndf relay handoff。devbasex/ai-plugins#6609）、会話ごとに上限 $1 秒まで待つ。応答しない会話は上限で済まなかったものにして次へ進む。
# 支度の残りへ足す JSON を 1 行で出す。済まなかった会話は handoff_missed、口を持たない前の版の NDF は unsupported、結果を読めなければ failed。打ち切ったら 75
handoff_all() {
  local out code=0
  if ! ndf relay handoff --progress > /dev/null 2>&1; then
    echo '{"handoff_skipped":"unsupported"}'
    return 0
  fi
  out=$(interruptible timeout $(($1 + 30)) ndf relay handoff --all --wait "$1" 2> /dev/null) || code=$?
  [ "$code" != 75 ] || return 75
  jq -r --arg n "$wrapper" '.items[]? | select(.name == $n) | .handoff // empty' <<< "$out" > "$resume_handoff" 2> /dev/null || true
  handoff_left <<< "$out"
}
