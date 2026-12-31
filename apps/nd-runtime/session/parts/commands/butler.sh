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
  [ "$(jq -r --arg n "$butler" '.items[] | select(.name == $n) | .running' <<< "$rows")" != true ] || exit 0
  dir=$(jq -r --arg n "$wrapper" '.items[] | select(.name == $n) | .cwd // empty' <<< "$rows")
  [ -n "$dir" ] || exit 0
  start_butler "$dir" || fail 14 "$(tail -c 800 "$work/.nd/butler.log")"
  ;;
