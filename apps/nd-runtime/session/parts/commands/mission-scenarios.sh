# root で打つ。標準入力の {パス: 中身} を、ミッションシナリオか、開発のセッションの Skill のプラグインとして置き直す。空の {} なら消すだけ。先に前のものを消すので、
# 置けなければ無いまま始まる。root も権限の制限（--cap-drop ALL）を受けるので、消す前に、書けなくしたフォルダを書けるように戻す。
# docker exec の umask は 0 のことがあるので、書いている途中のフォルダにも中の利用者を書かせないよう、先に絞る
mission-scenarios | session-skills)
  umask 022
  placed=$scenarios
  [ "$1" = mission-scenarios ] || placed=$session_skills
  for old in "$placed" "$placed.new"; do
    [ ! -e "$old" ] || { chmod -R u+w "$old" && rm -rf "$old"; }
  done
  python3 -c '
import json, os, sys
root, files = sys.argv[1], json.load(sys.stdin)
for path, text in files.items():
    target = os.path.join(root, path)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, "w", newline="") as out:
        out.write(text)' "$placed.new" || fail 1 "手順書を置けません"
  [ -e "$placed.new" ] || exit 0
  chmod -R a+rX,a-w "$placed.new" && mv "$placed.new" "$placed"
  ;;
