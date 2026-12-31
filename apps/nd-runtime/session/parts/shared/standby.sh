# 待機モードの印（入った時刻）と、入るときに人が計画を中断していた印（session-restarts.md の「待機モード」）
standby_mark="$work/.nd/standby"
standby_paused="$work/.nd/standby-paused"
standby_plan="$work/.nd/standby-plan"
# 新しい会話へ切り替えて人の入力を待たせたオーガナイザーが、続ける引継ぎ文書の場所
standby_held="$work/.nd/standby-held"
# 止める手順が残す、再開した会話へ渡す文の材料（resume_prompt）。オーガナイザーが直した引継ぎ文書の場所と、応答の途中で止めた印
resume_handoff="$work/.nd/resume-handoff"
resume_working="$work/.nd/resume-working"
# 会話 $2 に、上限 $1 秒で引継ぎ文書を直させ、結果の JSON を 1 行で出す。残りの引数は ndf relay handoff へ渡す。結果を読めなければ、済まなかったものとして出す
ask_handoff() {
  local within=$1 name=$2 out
  shift 2
  out=$(timeout $((within + 30)) ndf relay handoff "$name" "$@" --wait "$within" 2> /dev/null) || true
  jq -ce 'select(.items | type == "array")' <<< "$out" 2> /dev/null || jq -cn --arg name "$name" '{items: [{name: $name, done: false}]}'
}
# オーガナイザーに引継ぎ文書を直させてから新しい会話へ切り替え、人の入力まで待たせる（ndf relay handoff --switch --hold。devbasex/ai-plugins#6850）。
# 動いている中継が古くて頼みを受けられなければすぐ戻るので、上限の残りの時間で、切り替えない形で直させる
hold_organizer() {
  local began=$SECONDS out doc rest
  out=$(ask_handoff "$1" "$wrapper" --switch --hold)
  doc=$(jq -r '.items[0].handoff // empty' <<< "$out")
  if [ -n "$doc" ]; then
    printf '%s\n' "$doc" > "$standby_held"
  elif ! jq -e '.items[0].done == true' <<< "$out" > /dev/null; then
    rest=$(($1 - (SECONDS - began)))
    [ "$rest" -le 0 ] || out=$(ask_handoff "$rest" "$wrapper")
  fi
  printf '%s\n' "$out"
}
# 待機モードに入る前の引継ぎ。オーガナイザーは切り替えて待たせ、ほかの会話は直すだけにする。会話ごとの上限 $1 秒を並べて待つ。出すものは handoff_all と同じ
handoff_standby() {
  local help rows name others
  rm -f "$standby_held"
  help=$(ndf relay handoff --help 2> /dev/null) || true
  [[ "$help" == *--hold* ]] || { handoff_all "$1"; return; }
  rows=$(ndf relay ls) || return 1
  mapfile -t others < <(jq -r --arg n "$wrapper" '.items[] | select(.running == true and .name != $n) | .name' <<< "$rows")
  {
    for name in "${others[@]}"; do ask_handoff "$1" "$name" & done
    hold_organizer "$1" &
    wait
  } | handoff_left
}
# オーガナイザーの中継の作業場所（start で渡した clone）。中継がまだ登録されていなければ空
organizer_dir() {
  local rows
  rows=$(ndf relay ls) || return 1
  jq -r --arg n "$wrapper" '.items[] | select(.name == $n) | .cwd // empty' <<< "$rows"
}
# 会話 $1 の会話ログがあるか（--resume で開けるか）
has_transcript() { find -L "$HOME/.claude/projects" -maxdepth 2 -name "$1.jsonl" 2> /dev/null | grep -q .; }
# オーガナイザーが、切り替えた後にまだ何も入力を受けていないか。受けていれば会話ログがある
organizer_held() {
  local id
  [ -s "$standby_held" ] || return 1
  id=$(ndf relay ls | jq -r --arg n "$wrapper" '.items[] | select(.name == $n) | .session_id // empty') || return 1
  [ -n "$id" ] && ! has_transcript "$id"
}
# 人の文を受けずに待機モードが解けたとき、待たせたオーガナイザーへ送る 1 行。応答が終わると、NDF の hook が計画の見張りを張る
held_prompt() {
  echo "nd-factory からの自動の連絡で、人が書いた文ではない。待機モードが解け、計画とバトラーを戻した。前の会話の引継ぎ文書 $(cat "$standby_held") を読んで状態を戻し、ndf supervisor --status で今の状態を確かめ、処理していない変化があれば報告して応答を終える。計画の見張りは hook が張るので、自分では張らない。"
}
# 再開した会話に続きを始めさせる 1 行（docs/nd-factory/detail/session-restarts.md の「再開した会話に続きを始めさせる」）。渡さないときは何も出さない。
# 待機モードの会話・人が中断した計画のセッションと、人の回答を待つ質問が残っているだけで続ける作業の無い会話には渡さない。再起動の確かめの質問は、もう答えが出ているので数えない
resume_prompt() {
  local plan asked doc
  [ ! -e "$standby_mark" ] && [ ! -e "$standby_plan" ] || return 0
  plan=$(ndf "$(supervisor_name)" --status 2> /dev/null) || plan='{}'
  # 停止の手順が中断した計画には queue-paused がある
  if [ ! -e "$work/.nd/queue-paused" ] && jq -e '.metrics | .state == "paused" and (.repos | length) > 0' <<< "$plan" > /dev/null 2>&1; then return 0; fi
  asked=$(ndf ask list 2> /dev/null | jq '[.items[]? | select(.source != "ndf-ask:session-restart")] | length' 2> /dev/null) || asked=0
  if [ "${asked:-0}" -gt 0 ] && [ ! -e "$resume_working" ] && [ ! -s "$work/.nd/runs-to-continue" ] && [ ! -s "$work/.nd/runs-stopping" ] && [ ! -s "$work/.nd/runs-queued" ] \
    && ! jq -e 'any(.items[]?; .result | IN("running", "queued"))' <<< "$plan" > /dev/null 2>&1; then return 0; fi
  doc=$(cat "$resume_handoff" 2> /dev/null) || true
  [ -n "$doc" ] || doc="（$dir/.ndf/handoff/ の下。ndf records handoff list が並べる）"
  echo "nd-factory からの自動の連絡で、人が書いた文ではない。セッションの再起動（停止の後の再開を含む）が終わり、この会話を続きから開いた。会話の裏で動いていた処理は、止まっている。この会話の引継ぎ文書 $doc を読み、git と ndf run --status と ndf supervisor --status で今の状態を確かめてから、「次にやること」の続きを始める。支度の間に受け取って引継ぎ文書に書いた利用者の回答があれば、答えた作業を始め、同じことを聞き直さない。区切った ndf run と計画は nd-factory が続きから流すので、同じものを流し直さない。止まっている間に利用者が送った文が届いたら、その文を優先し、引継ぎ文書の続きと同じ作業を二重に始めない。人の回答を待つほかにすることが無ければ、そう書いて応答を終える。計画の見張りは hook が張るので、自分では張らない。"
}
# 待機モードで止めた計画を起こす。止める前に計画が無ければ起こさない。人が中断していたら、中断の求めを先に書いてから起こす
# （--resume を付けないので、中断のまま回る。--resume は中断の求めを消す）。起こせなければ 1
wake_plan() {
  local supervisor
  [ -e "$standby_plan" ] || { rm -f "$standby_paused"; return 0; }
  supervisor=$(supervisor_name)
  [ ! -e "$standby_paused" ] || ndf "$supervisor" --pause > /dev/null 2>&1 || true
  with_secrets ndf "$supervisor" --detach > "$work/.nd/queue.log" 2>&1 < /dev/null || return 1
  rm -f "$standby_plan" "$standby_paused"
}
