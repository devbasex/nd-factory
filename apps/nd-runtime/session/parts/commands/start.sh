# Claude Code を tmux で起動し（前の会話があれば続け）、中断したキューを続ける。$4 はミッションのセッションか相談のテーマの ID、
# $5 は theme.md の案を置くフォルダ（今あるテーマなら空）、$6 はミッションのセッションのブランチ。$4 があって $6 が無ければテーマの相談で、開発の工程を流さない
start)
  id=$2 dir=$(clone_dir "$3") theme=${4-} consulting=${4-}
  # 会話の始まりを待つ回数（1 回は 1 秒と、中継の一覧を読む時間）。起こした後と、前に起こした中継が動いていたとき
  start_tries=${ND_START_TRIES:-60} recheck_tries=10
  cd "$dir"
  if [ -n "${6-}" ]; then
    consulting=
    echo "$6 $theme ${5-}" > "$mission"
  else
    rm -f "$mission"
  fi
  echo "${consulting:+$consulting - ${5-}}" > "$consultation"
  # 移ってきて初めて起こす。印を消すと、この後は今の作業場所を使い続ける。移ってきたことの案内は、次の再開からは出さない
  if [ -e "$work/.nd/carry-arriving" ]; then rm -f "$work/.nd/carry-arriving"; else rm -f "$carried"; fi
  # テーマの相談の作業場所には、依存を入れる worktree が無い
  [ -z "$consulting" ] || rm -f "$carry_deps"
  settle_stopping
  # フロントの置き場の ID を、セッションの ID にそろえる。会話ログの実体は、自分の分だけをマウントした nd-relay に置く
  mkdir -p "$HOME/.config/nd-relay"
  printf '%s\n' "$id" > "$HOME/.config/nd-relay/container-id"
  # アカウントの置き場は同じ PC のセッションで共有するので、アカウントの projects は自分の置き場へのリンクにしない
  ND_RELAY_SHARED_ACCOUNTS=1 sh /opt/nd-session/nd-relay-container-setup.sh > /dev/null
  node "$image_runtime" hook-install > /dev/null

  # 端末の画面。中身（メールアドレスなど）は標準エラーへ出さない。失敗の理由としてサービスへ送られる
  screen() { tmux -L ndf-lanes capture-pane -p -t "$wrapper" 2> /dev/null || true; }
  # 選択画面で止まっているか（src/terminal.ts の awaitsChoice と同じ印）
  blocked() { screen | grep -qiE '❯ *[0-9]+\.|enter to [a-z]'; }
  save_screen() { (umask 077; screen > "$work/.nd/screen.log"); }
  row() { ndf relay ls | jq -r --arg n "$wrapper" ".items[] | select(.name == \$n) | $1"; }
  relaying() { [ "$(row .running)" = true ]; }
  # SessionStart の hook がオーガナイザーのセッションファイルを書けば、会話が始まっている。同じ置き場にある、バトラーの会話と状態のファイルは数えない
  conversing() {
    local file
    for file in "$relay/$id/sessions/"*.json; do
      ! jq -e '.role == "organizer"' "$file" > /dev/null 2>&1 || return 0
    done
    return 1
  }
  # 最後の会話。区切らずに落ちたときは NDF の一覧から、どちらにも無ければ（初回）セッションの ID から決める
  last_conversation() {
    local last
    last=$(row '.session_id // empty')
    [ -n "$last" ] || last=$(cat "$work/.nd/conversation" 2> /dev/null || echo "${id#ses_}")
    echo "$last"
  }
  # 再開した会話が選択画面で止まっているときは、止めずに残す。nd ランタイムが会話に知らせ、人が端末で答えると続く
  answerable() { has_transcript "$(last_conversation)" && blocked; }
  # 会話の始まりを $1 回まで待つ。中継が終わるか、動いたまま始まらなければ 1 を返す
  await_conversation() {
    for _ in $(seq "$1"); do
      ! conversing || return 0
      relaying || { sleep 2; relaying || return 1; }
      sleep 1
    done
    conversing || answerable
  }
  # 会話の始まらない中継を止める。次に起こすときに置き場のセッションファイルを消すので、先に立ったバトラーも止め、下の start_butler で立て直す
  stop_relays() { for name in "$butler" "$wrapper"; do ndf relay stop "$name" > /dev/null || true; done; }
  # 会話を待っている印（docs/nd-factory/stopped-session-reading.md の「会話が始まる前かの見分け方」）。中身は、新しい会話（session-id）か再開（resume）か
  awaiting=$work/.nd/awaiting-conversation
  launch() {
    local last how first=() more=() prompt
    last=$(last_conversation)
    if has_transcript "$last"; then
      how=--resume
      prompt=$(resume_prompt)
      [ -z "$prompt" ] || first=("$prompt")
    else
      how=--session-id
      # 待機モードで人の入力を待ったまま止まった会話は、中身がまだ無い。引継ぎ文書から続けさせる
      [ ! -s "$standby_held" ] || first=("$(held_prompt)")
    fi
    rm -f "$relay/$id/sessions/"*.json
    trust "$dir"
    # 会話の量の上限の延長に答えられると NDF へ名乗る（docs/nd-factory/context-extension.md）。バトラーの中継には渡さない
    [ -z "${ND_CONTEXT_EXTENSION-}" ] || more+=(NDF_RELAY_EXTENSION=1)
    printf '%s\n' "${how#--}" > "$awaiting"
    with_secrets env "${more[@]}" ndf relay spawn --name "$wrapper" --cwd "$dir" -- --permission-mode bypassPermissions --append-system-prompt "$guide_head" "$how" "$last" "${first[@]}" > "$work/.nd/spawn.log" 2>&1 || fail 14 "$(tail -c 800 "$work/.nd/spawn.log")"
  }
  # 始まらなかった理由。端末の表示の中身は書かない。中継が終わると端末も消えて写しに何も残らないので、中継が残した理由
  # （アカウントがすべて利用上限のときの、リセットの時刻など）を書く
  unstarted() {
    local why
    if ! relaying; then
      why=$(row '.reason // empty')
      echo "Claude Code が会話の始まる前に終わりました${why:+: $why}"
    elif blocked; then echo "Claude Code の会話が始まりません（端末が、選ぶ答えを待っています）"
    else echo "Claude Code の会話が始まりません"; fi
  }
  started=
  # 前に打った start が失敗し、中継だけが動いていることがある。会話の無いまま済んだことにすると、フロントは会話を開けないので、起こし直す（#2802）
  if relaying; then
    if await_conversation "$recheck_tries"; then started=yes; else stop_relays; fi
  fi
  if [ -z "$started" ]; then
    [ "$(ndf relay account list 2> /dev/null | jq '.items | length' || true)" -gt 0 ] || claude auth status > /dev/null 2>&1 || fail 13 "Claude にログインしていません"
    launch "$@"
    if ! await_conversation "$start_tries"; then
      # ほかのセッションの停止と重なったときなど、1 回目だけ始まらないことがある。nd ランタイムはこの行を読んで、ログに残す
      save_screen
      echo "relaunched: $(unstarted)"
      stop_relays
      launch "$@"
      if ! await_conversation "$start_tries"; then
        save_screen
        why=$(unstarted)
        [ ! -s "$work/.nd/screen.log" ] || why+="。止まったときの端末の画面は、コンテナの中の $work/.nd/screen.log にあります"
        fail 14 "$why"
      fi
    fi
  fi
  # 印は hook が先に消す。印を知らない前の版の hook が受けた会話でも、始まった後の表示を渡さない
  ! conversing || rm -f "$awaiting"
  rm -f "$standby_held" "$resume_handoff" "$resume_working"
  # テーマの相談では、バトラーもキューも使わない
  [ -z "$consulting" ] || exit 0
  # 始め直したので、バージョンの違いで再起動を聞いた質問は要らない。取り下げられなければ、ハートビートの `butler` が試し直す
  clear_restart_ask || true
  # バトラーは、オーガナイザーの起動を待たせないよう、その後に立てる。立たなくても始める。ハートビートの `butler` が立て直す
  start_butler "$dir" || true
  hold_subs
  # 待機モードのまま止めたセッションの再開。印を消し、人の中断を保って計画を起こす（session-restarts.md の「待機モード」の「停止・再開」）
  if [ -e "$standby_mark" ] || [ -e "$standby_plan" ]; then
    rm -f "$standby_mark"
    wake_plan || fail 14 "$(tail -c 800 "$work/.nd/queue.log")"
  fi
  # 停止で中断したキューと、区切らずに落ちて動かすプロセスの無いキューを続ける。人が中断したものは、そのままにする
  supervisor=$(supervisor_name)
  if [ -e "$work/.nd/queue-paused" ] || ndf "$supervisor" --status | jq -e '.metrics | .state == "running" and (.repos | length) > 0 and .runner == null' > /dev/null; then
    with_secrets ndf "$supervisor" --resume --detach > "$work/.nd/queue.log" 2>&1 || fail 14 "$(tail -c 800 "$work/.nd/queue.log")"
    rm -f "$work/.nd/queue-paused"
  fi
  continue_stopped
  requeue_waiting
  join_plan
  # 移ってきた作業場所の依存を裏で入れる。途中で止まっていれば、次の再開でやり直す
  [ ! -e "$carry_deps" ] || setsid -f bash "$0" carry-deps > /dev/null 2>&1 < /dev/null
  ;;
