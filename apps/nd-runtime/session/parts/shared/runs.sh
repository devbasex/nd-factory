# 止める手順の支度を打ち切る印。取りやめか強制への切り替えで、nd ランタイムが interrupt で置く（session-restarts.md の「支度の進みと切り替え」）
stop_interrupt="$work/.nd/stop-interrupt"
interrupted() { [ -e "$stop_interrupt" ]; }
# コマンドを裏で打ち、終わるか、打ち切りの印が置かれるまで待つ。打ち切ったら 75 を返す
interruptible() {
  "$@" &
  local job=$!
  while kill -0 "$job" 2> /dev/null; do
    if interrupted; then
      kill "$job" 2> /dev/null || true
      wait "$job" 2> /dev/null || true
      return 75
    fi
    sleep 1
  done
  wait "$job"
}
# 作業場所の clone の場所を 1 行ずつ出す。主リポジトリ（呼ぶ側の dir）が先で、サブリポジトリが続く
clones() {
  echo "$dir"
  find "$work" -mindepth 2 -maxdepth 2 -name .git -type d | sed 's:/\.git$::' | sort | grep -Fxv -- "$dir" || true
}
# clone $1 の ndf run の一覧。会話と同じシークレットと PATH で読む（#2440）
runs_in() { (cd "$1" && with_secrets ndf run --status) < /dev/null; }
# 実行の記録（.nd/$1。1 行に {name, updated_at, repo}）を clone ごとに分け、「$2 <clone> <その clone の行>」を呼ぶ。同じ番号の Issue が 2 つの
# リポジトリにあるので、番号だけで照らさない。repo の無い行は前の版が残したもので、主リポジトリのものとして読む。失敗を返した clone の行だけを残す
each_clone() {
  local file="$work/.nd/$1" clone names lines rest=
  [ -s "$file" ] || return 0
  names=$(jq -r --arg main "$dir" '.repo // $main' "$file" | sort -u) || return 0
  while IFS= read -r clone; do
    lines=$(jq -c --arg main "$dir" --arg clone "$clone" 'select((.repo // $main) == $clone)' "$file")
    "$2" "$clone" "$lines" || rest+=$lines$'\n'
  done <<< "$names"
  if [ -n "$rest" ]; then printf '%s' "$rest" > "$file.new" && mv -f "$file.new" "$file"; else rm -f "$file"; fi
}
# 停止で止めた実行を、最終更新と一緒に runs-interrupted へ残す。フロントが、人が止めたものと見分けて「中断」と出す（session-queues.ts）。
# runs-stopping は、止める前に書く番号。書き終えるまで残すので、途中で読んでも打ち切られても見分けられる。まだ動いている実行があれば、次の起動で残す。
# runs-to-continue は、次の再開で続ける実行。止まりを確かめる前に落ちたもの（lost）も、人が止めたのではないので続ける
settle_stopping() { each_clone runs-stopping settle_in; }
settle_in() {
  local names status
  names=$(jq -cs 'map(.name)' <<< "$2") && status=$(runs_in "$1") || return 1
  jq -c --arg repo "$1" --argjson names "$names" '.items[] | select((.result | IN("stopped_by_user", "lost")) and (.name | IN($names[]))) | {name, updated_at, repo: $repo}' <<< "$status" >> "$work/.nd/runs-to-continue" || return 1
  jq -c --arg repo "$1" --argjson names "$names" '.items[] | select(.result == "stopped_by_user" and (.name | IN($names[]))) | {name, updated_at, repo: $repo}' <<< "$status" >> "$work/.nd/runs-interrupted" || return 1
  ! jq -e --argjson names "$names" 'any(.items[]; .result == "running" and (.name | IN($names[])))' <<< "$status" > /dev/null
}
# clone $1 の実行 $2（Issue の番号）が始まったので、前に始められなかった理由（runs-interrupted の problem の行）を外す。
# 残すと、始めた後に取り消されて NDF の一覧から消えたときに、フロントが理由からまた行を作る（session-queues.ts）
forget_problem() {
  local file="$work/.nd/runs-interrupted"
  [ -s "$file" ] || return 0
  if jq -c --arg main "$dir" --arg clone "$1" --arg name "#$2" 'select((.problem != null and .name == $name and (.repo // $main) == $clone) | not)' "$file" > "$file.new"; then mv -f "$file.new" "$file"; else rm -f "$file.new"; fi
}
# clone $1 の実行 $2（1 行に {name, updated_at, repo}）を 1 件ずつ `ndf run <番号> --detach` で始める。始められなければ、理由を runs-interrupted に残す。
# 印の最終更新は、始められなかった後の行の最終更新が新しければそれにし、フロントがその行に理由を添えられるようにする。
# 行が無ければ、フロントに出す「中断」の行を、nd ランタイムが印から作る（session-queues.ts）
start_recorded() {
  local run number problem now
  while IFS= read -r run; do
    [ -n "$run" ] || continue
    number=$(jq -r '.name | ltrimstr("#")' <<< "$run")
    (cd "$1" && with_secrets ndf run "$number" --detach) > "$work/.nd/run.log" 2>&1 < /dev/null && { forget_problem "$1" "$number"; continue; }
    problem=$(tail -n 1 "$work/.nd/run.log" | jq -r '.cause.detail // empty' 2> /dev/null || true)
    [ -n "$problem" ] || problem=$(tail -c 800 "$work/.nd/run.log")
    now=$(runs_in "$1" 2> /dev/null || echo '{"items":[]}')
    jq -c --arg problem "$problem" --argjson now "$now" '. as $run | ([.updated_at, ($now.items[]? | select(.name == $run.name) | .updated_at)] | max) as $at | . + {updated_at: $at, $problem}' <<< "$run" >> "$work/.nd/runs-interrupted"
  done <<< "$2"
}
# 停止の手順で区切った実行を、止まった工程から続ける。その後に動いたものと、終わったものは続けない
continue_stopped() { each_clone runs-to-continue continue_in; }
continue_in() {
  local stopped status runs
  stopped=$(jq -cs 'map({name, updated_at})' <<< "$2") && status=$(runs_in "$1") || return 1
  runs=$(jq -c --arg repo "$1" --argjson stopped "$stopped" '.items[] | select(.result | IN("stopped_by_user", "lost")) | {name, updated_at} | select(IN($stopped[])) | . + {repo: $repo}' <<< "$status") || return 1
  start_recorded "$1" "$runs"
}
# 停止のときにスロットの空きを待っていた（queued）実行を、待ちに戻す。待たせていたプロセスは停止で消え、`ndf run --status` から行が消えるか、
# 前の回の行に戻る。その行が待ち始めた時刻より後に変わったもの（人が止めた・流し直した）は戻さない
requeue_waiting() { each_clone runs-queued requeue_in; }
requeue_in() {
  local status runs
  status=$(runs_in "$1") || return 1
  runs=$(jq -c -s --arg repo "$1" --argjson status "$status" 'map({name, updated_at}) | unique[] | . as $w | select(all($status.items[]; .name != $w.name or .updated_at <= $w.updated_at)) | . + {repo: $repo}' <<< "$2") || return 1
  start_recorded "$1" "$runs"
}
# 動いている実行 $2（1 行に {name, repo}）を、clone ごとに並べて、上限 $1 秒で区切る。打ち切られたら、待っているコマンドも止める
stop_running() {
  local clone numbers
  trap 'kill $(jobs -p) 2> /dev/null' TERM
  while IFS= read -r clone; do
    mapfile -t numbers < <(jq -r --arg clone "$clone" 'select(.repo == $clone) | .name | ltrimstr("#")' <<< "$2")
    (cd "$clone" && exec timeout "$1" ndf run --stop "${numbers[@]}") > /dev/null &
  done < <(jq -r .repo <<< "$2" | sort -u)
  wait
}
