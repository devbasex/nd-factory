# 接続した Chrome での承認の決まり（docs/nd-factory/local-browser.md の「記録の残り方」）。承認の操作を API が断るミッションのセッションと、相談には足さない
browser_approval_guide='- 接続した Chrome の nd-factory のページで、本番へのマージ・リリース・版上げの承認と、NDF の共通原則が人の承認を求める操作は、本人が会話で名指しして頼んだときだけ押す。押せても、頼まれていなければ押さず、答えを待つ。'
tell_browser_approval() {
  [ -n "$1" ] || printf '%s\n' "$browser_approval_guide"
}
