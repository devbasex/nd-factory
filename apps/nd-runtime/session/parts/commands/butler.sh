# ハートビートごとに打つ。テーマの相談のほかのセッションで、バトラーの中継が消えていれば、オーガナイザーと同じ clone で立て直す。動いていれば何もしない。
# オーガナイザーの中継がまだ登録されていない（始める途中）か、テーマの相談なら何もしない。オーガナイザーの会話が終わっていても立てる
butler)
  # 待機モードの間は立て直さず、入った時刻を知らせる（下の standby）
  if [ -s "$standby_mark" ]; then echo "standby_at: $(cat "$standby_mark")"; exit 0; fi
  [ -e "$consultation" ] || exit 0
  read -r theme _ < "$consultation" || true
  [ -z "$theme" ] || exit 0
  # 値を待っているか、取得か計画へ加えられない理由の残るサブリポジトリがあれば、5 分ごとに見直す
  [ -z "$(find "$work/.nd" -maxdepth 1 \( -name 'awaiting-patrol-*' -o -name 'sub-problem-*' \) -mmin +4 -print -quit 2> /dev/null)" ] || setsid -f bash "$0" sub-patrols > /dev/null 2>&1 < /dev/null
  rows=$(ndf relay ls) || fail 14 "ndf relay ls を読めません"
  dir=$(jq -r --arg n "$wrapper" '.items[] | select(.name == $n) | .cwd // empty' <<< "$rows")
  if [ "$(jq -r --arg n "$butler" '.items[] | select(.name == $n) | .running' <<< "$rows")" = true ]; then
    # 再起動せずに両方が今のバージョンで動いたら、再起動を聞いた質問は要らない。取り下げられなければ、次のハートビートで試し直す
    if [ -e "$restart_asked" ] && [ -d "$dir" ] && runs_current "$rows"; then cd "$dir"; clear_restart_ask || true; fi
    exit 0
  fi
  [ -n "$dir" ] || exit 0
  start_butler "$dir" && exit 0
  why=$(tail -c 800 "$work/.nd/butler.log")
  # 動いている中継と今の NDF のメジャーバージョンが違えば、NDF は起動を断る。ほかの失敗と見分けられるよう、専用の終了コードで知らせる
  rows=$(ndf relay ls) || fail 14 "$why"
  mixed=$(mixed_versions "$rows") || fail 14 "$why"
  [ -n "$mixed" ] || fail 14 "$why"
  echo "version_mixed: $mixed"
  fail 23 "$why"
  ;;
