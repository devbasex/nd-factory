# 別の PC から移ってきたばかりのときの案内（docs/nd-factory/session-move.md の「移した先での戻し方」）。戻す処理（session-carry-restore.ts）が、戻したことの記録と、
# 後の分と依存がまだ済んでいない印を置く。記録は次の再開で、印は済んだときに消す
carried=$work/.nd/carried.json
carry_rest=$work/.nd/carry-rest
carry_deps=$work/.nd/carry-deps
moved_guide() {
  if [ -e "$carry_rest" ] || [ -e "$carry_deps" ]; then
    echo "- このセッションは別の PC から移ったばかりで、依存パッケージと前の会話ログは入れている途中である。$carry_deps がある間は依存を、$carry_rest がある間は前の会話ログを入れている。依存の要るテストは、済むのを待つか、自分で入れてから打つ。"
  fi
  [ -s "$carried" ] || return 0
  jq -r '(if .restart then "- 別の PC から移したときに ndf の記録を戻せなかったので、計画と途中だった ndf run は続かず、始め直しが要る" + (if .runs == [] then "" else "（" + (.runs | join("・")) + "）" end) + "。ブランチと Pull Request が既に無いかを確かめてから始め直す。" else empty end),
    (if .interrupted == [] then empty else "- 次の worktree は、衝突の解消か rebase の途中で移った。ファイルは戻したが、途中の操作は引き継いでいないので、状態を確かめて打ち直す: " + (.interrupted | join("・")) end)' "$carried" 2> /dev/null || true
}
tell_moved() {
  moved_guide
}
