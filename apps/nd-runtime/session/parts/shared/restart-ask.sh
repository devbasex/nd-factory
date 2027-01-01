# NDF のメジャーバージョンの違いで再起動を聞いた印（docs/nd-factory/detail/session-restarts.md の「バージョンの違いで再起動を聞く」）。中身は「動いている側 今の側 質問の ID」
restart_asked="$work/.nd/restart-asked"
# 今入っている NDF のメジャーバージョン。読めなければ空
ndf_major() {
  local version
  version=$(ndf --version 2> /dev/null) || version=
  [[ ! "$version" =~ ^ndf\ ([0-9]+)\. ]] || echo "${BASH_REMATCH[1]}"
}
# 中継の一覧 $1 に、今とメジャーバージョンの違う動いている中継があれば「動いている側 今の側」を出す。バージョンの分からない中継は数えない
mixed_versions() {
  local current
  current=$(ndf_major)
  [ -n "$current" ] || return 0
  jq -r --arg c "$current" '[.items[] | select(.running == true) | .version // "" | capture("^(?<major>[0-9]+)\\.").major | select(. != $c)] | first // empty | "\(.) \($c)"' <<< "$1"
}
# 中継の一覧 $1 で、オーガナイザーとバトラーの両方が、今のメジャーバージョンで動いているか
runs_current() {
  local current
  current=$(ndf_major)
  [ -n "$current" ] && jq -e --arg c "$current" --arg o "$wrapper" --arg b "$butler" '[.items[] | select((.name == $o or .name == $b) and .running == true and ((.version // "") | startswith($c + ".")))] | length == 2' <<< "$1" > /dev/null
}
# 答えを待っている、再起動を聞く質問の ID。区分は contracts の RESTART_ASK_SOURCE と同じ
waiting_restarts() { ndf ask list | jq -r '.items[]? | select(.source == "ndf-ask:session-restart") | .id'; }
retract_restart() { ndf ask retract "$1" --reason "NDF のバージョンの状況が変わり、この質問は要らなくなった" > /dev/null; }
# 印の質問がまだ答えを待っていれば取り下げ、印を消す。リポジトリの clone の中で打つ
clear_restart_ask() {
  local id waiting
  [ -e "$restart_asked" ] || return 0
  read -r _ _ id < "$restart_asked" || true
  waiting=$(waiting_restarts) || return 1
  if [ -n "$id" ] && grep -qxF -- "$id" <<< "$waiting"; then retract_restart "$id" || return 1; fi
  rm -f "$restart_asked"
}
