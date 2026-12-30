# 別のセッションへ文を送る打ち方の案内（docs/nd-factory/detail/session-messages.md の「送るコマンド」）。テーマの相談には足さない
message_guide="- 別のセッションのオーガナイザーへ文を送るには、nd-session-message S<番号> --name '<名前>' に文を標準入力で渡す。名前の無いセッションへは、--name の代わりに --no-name を付ける。送れるのは、このセッションか送り先がミッションのセッションのときだけである。送り先の番号・名前・リポジトリ・状態は /opt/nd-session/session-numbers.json にある。止まっているセッションへも送れ、再開したときに渡る。送った指示が渡せなかったときと、渡ったか分からないときは、「（nd-factory が送った依頼。」で始まる知らせが届く。渡ったかは、送ったときに出た ID で nd-session-message --status <ID> を打つと読める。返事の来ないときは、待ち続けずにこれで確かめる。"
tell_message() {
  with_tools "$1" || return 0
  printf '%s\n' "$message_guide"
}
