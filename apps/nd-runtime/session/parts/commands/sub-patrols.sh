# 値を待っているサブリポジトリを見直す。butler が裏で打つ。メインのリポジトリに値が入っていれば計画へ加え、会話が先に加えていれば外す
sub-patrols)
  find "$work/.nd" -maxdepth 1 -name 'awaiting-patrol-*' -exec touch {} +
  hold_subs
  join_plan
  ;;
