# 待機モードから戻す。印を消し、バトラーを立ててから計画を起こす（答えの依頼がバトラーへ渡る前に期限が切れないように）。
# 人が中断していたら、中断の求めを先に書いてから起こす（--resume を付けないので、中断のまま回る）。待機モードでなければ何もしない
wake)
  [ -s "$standby_mark" ] || exit 0
  dir=$(organizer_dir) || fail 14 "ndf relay ls を読めません"
  at=$(cat "$standby_mark")
  rm -f "$standby_mark"
  [ -d "$dir" ] || exit 0
  cd "$dir"
  start_butler "$dir" || true
  hold_subs
  wake_plan || { printf '%s\n' "$at" > "$standby_mark"; fail 14 "$(tail -c 800 "$work/.nd/queue.log")"; }
  join_plan
  # 承認への答えだけで起きたときは、オーガナイザーに文が届かない。待たせたままだと計画の見張りが付かないので、続きを頼む
  if organizer_held; then
    tmux -L ndf-lanes send-keys -t "$wrapper" -l -- "$(held_prompt)" && sleep 0.3 && tmux -L ndf-lanes send-keys -t "$wrapper" Enter || true
  fi
  rm -f "$standby_held"
  ;;
