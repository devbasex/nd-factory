# 会話から再起動を頼む案内（docs/nd-factory/detail/session-restarts.md の「会話から頼む」）。区分は contracts の RESTART_ASK_SOURCE と同じ。
# テーマの相談のコンテナは ndf ask を使わないので、テーマの相談には足さない
restart_guide='- 利用者が会話でこのセッションの再起動を頼んだら、自分では止めない。ndf ask open で、source を ndf-ask:session-restart にした質問を出す（question はこのセッションを再起動するか、options は「再起動する」と「再起動しない」）。利用者がフロントで「再起動」を押したときだけ、nd-factory が止める前の支度をしてから再起動する。押されるまで、このセッションは止まらない。ほかのセッションの再起動は頼まない。'
tell_restart() {
  with_tools "$1" || return 0
  printf '%s\n' "$restart_guide"
}
