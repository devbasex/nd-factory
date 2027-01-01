# NDF のメジャーバージョンの違い（$2 は動いている側、$3 は今の側）でバトラーを立てられないとき、再起動するかを聞く質問を 1 件だけ出す。
# 標準入力は、言語ごとの依頼の中身（contracts の versionRestartAsks）。今の側がもう一度変わるまで、答えを待つ間も「再起動しない」の後も重ねない
ask-restart)
  asks=$(cat) asked_current= asked_id= other=
  [ ! -s "$restart_asked" ] || read -r _ asked_current asked_id < "$restart_asked" || true
  [ "$asked_current" != "$3" ] || exit 0
  dir=$(organizer_dir) || fail 14 "ndf relay ls を読めません"
  [ -n "$dir" ] || fail 14 "オーガナイザーの中継がありません"
  cd "$dir"
  waiting=$(waiting_restarts) || fail 14 "ndf ask list を読めません"
  for id in $waiting; do
    if [ "$id" = "$asked_id" ]; then retract_restart "$id" || fail 14 "前の質問を取り下げられません"; else other=$id; fi
  done
  # 会話から頼んだ再起動か、印を残す前に落ちたときの質問があれば、新しく出さない
  if [ -n "$other" ]; then echo "$2 $3 $other" > "$restart_asked"; exit 0; fi
  asks_in=$(jq -r '.language // "ja"' "$language" 2> /dev/null) || asks_in=ja
  [ "$asks_in" = ja ] || asks_in=en
  versions="$work/.nd/restart-versions.txt"
  { ndf relay ls | jq -r '.items[] | select(.running == true) | "\(.name): \(.version // "-")"'; ndf --version; } > "$versions"
  out=$(jq -c --arg l "$asks_in" --arg place "$versions" '.[$l] | .target.place = $place' <<< "$asks" | ndf ask open --language "$asks_in") || fail 14 "$(tail -c 800 <<< "$out")"
  echo "$2 $3 $(jq -r '.items[0].id // empty' <<< "$out" 2> /dev/null || true)" > "$restart_asked"
  ;;
