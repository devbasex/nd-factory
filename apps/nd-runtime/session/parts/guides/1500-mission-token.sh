# ミッションの証明で nd-factory の API を呼ぶ案内。証明は会話の始まった後に届くので、`mission-token` が先に置く宛先で決める
mission_token_guide() {
  [ -r "$secrets/mission/api" ] || return 0
  echo "- nd-factory の API を、利用者の権限で呼べる。curl -sS -H @$secrets/mission/header -H 'content-type: application/json' -d '<JSON>' $(cat "$secrets/mission/api")/v1/<経路> と打つ。承認には答えられない。証明は 1 時間で切れ、自動で差し替わるので、値を控えず、毎回このファイルから渡す。値を会話にもファイルにも書かない。ファイルがまだ無ければ、少し待つ。"
}
tell_mission_token() {
  mission_token_guide
}
