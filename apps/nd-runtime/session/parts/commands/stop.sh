# 流している作業を工程の境目で区切り、会話の ID を残してから Claude Code を止める。$3 は区切りを待つ秒。
# 強制でなければ、区切った後に引継ぎ文書と push の支度をし、済まなかったものを「left: <JSON>」の 1 行で出す（session-restarts.md の「止める前の支度と強制」）。
# $4 が force なら強制で、区切りを待たず、止めた実行の番号と会話の ID だけを残す。
# 止めた実行は、区切らずに落ちたもの（lost）として、次の start の settle_stopping が続ける実行に回す。キューは止めずに落とし、次の start が続ける
stop)
  dir=$(clone_dir "$2") within=$3 force=${4-} push_within=60 handoff_within=120
  rm -f "$stop_interrupt" "$resume_handoff" "$resume_working"
  [ -d "$dir" ] || exit 0
  cd "$dir"
  last=$(ndf relay ls | jq -r --arg n "$wrapper" '.items[] | select(.name == $n) | .session_id // empty') || last=
  # 応答の途中で止める会話には、再開で続ける作業がある（src/sessions.ts の workingPath。引継ぎの後は印が消えるので、先に見る）
  [ -z "$last" ] || [ ! -e "$relay/$(cat "$HOME/.config/nd-relay/container-id" 2> /dev/null)/sessions/$last.working" ] || touch "$resume_working"
  supervisor=$(supervisor_name)
  state() { ndf "$supervisor" --status | jq -r "$1"; }
  # 支度の段階を「step: <段階>」の 1 行で出す。nd ランタイムが読んで知らせる。打ち切りの印があれば、Claude Code を止めずに 75 で終わる
  # （区切ったキューと実行は、続けて打つ start が続きから進める）
  phase() { interrupted && exit 75; [ "$force" = force ] || echo "step: $1"; }
  phase settle
  # 上限までに中断しなかったスーパーバイザー。止めた後は、動かすプロセスの無い running として、次の始める手順が続ける
  queue_left=false
  if [ "$force" != force ] && [ "$(state '.metrics | (.repos | length) > 0 and .state != "paused"')" = true ]; then
    touch "$work/.nd/queue-paused"
    ndf "$supervisor" --pause --within "$within" > /dev/null || true
    queue_left=true
    for _ in $(seq $((within + 30))); do
      [ "$(state '.metrics.state')" = paused ] && queue_left=false && break
      interrupted && exit 75
      sleep 1
    done
  fi
  # キューの外で流している、すべての clone の ndf run。キューの分は再開で続くので、--stop で止めない（止めると、人が止めたものとして続かなくなる）
  # スロットの空きを待つ実行は、停止で待たせていたプロセスが消えるので、止めずに待ち始めた時刻と一緒に runs-queued へ残し、再開で待ちに戻す
  plan=$(ndf "$supervisor" --status || true)
  running=
  while IFS= read -r clone; do
    queued=$(jq -c --arg dir "$clone" '[.items[]? | select(.kind == "issue" and .repo == $dir) | .name]' <<< "$plan" || true)
    runs=$(runs_in "$clone") || runs='{"items":[]}'
    jq -c --arg repo "$clone" --argjson queued "${queued:-[]}" '.items[] | select(.result == "queued" and (.name | IN($queued[]) | not)) | {name, updated_at, repo: $repo}' <<< "$runs" >> "$work/.nd/runs-queued" || true
    running+=$(jq -c --arg repo "$clone" --argjson queued "${queued:-[]}" '.items[] | select(.result == "running" and (.name | IN($queued[]) | not)) | {name, repo: $repo}' <<< "$runs" || true)$'\n'
  done < <(clones)
  running=$(grep . <<< "$running" || true)
  if [ -n "$running" ]; then
    printf '%s\n' "$running" >> "$work/.nd/runs-stopping"
    if [ "$force" != force ]; then
      interruptible stop_running "$within" "$running" || [ $? != 75 ] || exit 75
    fi
  fi
  settle_stopping
  last=$(ndf relay ls | jq -r --arg n "$wrapper" '.items[] | select(.name == $n) | .session_id // empty')
  [ -z "$last" ] || printf '%s\n' "$last" > "$work/.nd/conversation"
  # 支度の残り。上限までに区切れなかった実行（runs-stopping に残る番号）・中断しなかったスーパーバイザーと、引継ぎ文書を直さなかった会話と、
  # push できなかったブランチを 1 行の JSON で出す。強制では支度をしない
  if [ "$force" != force ]; then
    phase handoff
    # 待機モードで人の入力を待つ間は、引継ぎ文書は入るときに直してある。頼んでも、応答していない会話には届かない
    if organizer_held; then handoff='{}'; else handoff=$(handoff_all "$handoff_within") || { [ $? != 75 ] || exit 75; handoff='{"handoff_skipped":"failed"}'; }; fi
    phase push
    unpushed=$(push_branches "$push_within" | jq -cs '.[:32]') || unpushed='[]'
    # 主リポジトリの実行は番号だけを runs に、サブリポジトリの実行はフォルダの名前を添えて sub_runs に出す
    left=$(jq -cs --arg main "$dir" '[.[] | {repo: (.repo // $main), issue: (.name | ltrimstr("#") | tonumber)}] | unique
      | {runs: [.[] | select(.repo == $main) | .issue][:32]} + ([.[] | select(.repo != $main) | {repository: (.repo | split("/") | last), issue}][:32] | if . == [] then {} else {sub_runs: .} end)' "$work/.nd/runs-stopping" 2> /dev/null) || left='{"runs":[]}'
    echo "left: $(jq -cn --argjson unpushed "$unpushed" --argjson runs "$left" --argjson queue "$queue_left" --argjson handoff "$handoff" '{unpushed: $unpushed} + $runs + (if $queue then {queue: true} else {} end) + $handoff')"
  fi
  phase stop
  ndf relay stop "$wrapper" > /dev/null || true
  ;;
