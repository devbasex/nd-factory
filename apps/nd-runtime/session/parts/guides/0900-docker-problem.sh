# サイドカーを起こせず、Docker の無いまま始めたミッションのセッションの理由（session-containers.md の「サイドカーを起こせないとき」）。nd ランタイムが始めるたびに root で置き、起こせれば消す
docker_problem=${ND_DOCKER_PROBLEM:-/opt/nd-session/docker-problem.json}
docker_problem_guide() {
  [ -s "$docker_problem" ] || return 0
  jq -r '"- このセッションでは Docker を使えない（PC で Docker のサイドカーを起こせなかった）。会話と、Docker の要らない作業は続けられる。理由はセッションの見出しに出ているので、自分からは伝えない。Docker の要る作業を頼まれたら、使えないことと、直し方がヘルプの「セッションで Docker を使えないとき」にあることを伝える。" + (if .text == "" then "" else "理由の詳しい中身:\n" + .text end)' "$docker_problem" 2> /dev/null || true
}
tell_docker_problem() {
  with_tools "$1" || return 0
  docker_problem_guide
}
