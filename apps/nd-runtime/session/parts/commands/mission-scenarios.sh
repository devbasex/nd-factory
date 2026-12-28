# root で打つ。標準入力の {パス: 中身} をミッションシナリオのプラグインとして置き直す。空の {} なら消すだけ。先に前のものを消すので、置けなければ
# ミッションシナリオの無いまま始まる。root も権限の制限（--cap-drop ALL）を受けるので、消す前に、書けなくしたフォルダを書けるように戻す。
# docker exec の umask は 0 のことがあるので、書いている途中のフォルダにも中の利用者を書かせないよう、先に絞る
mission-scenarios)
  umask 022
  for old in "$scenarios" "$scenarios.new"; do
    [ ! -e "$old" ] || { chmod -R u+w "$old" && rm -rf "$old"; }
  done
  python3 -c '
import json, os, sys
root, files = sys.argv[1], json.load(sys.stdin)
for path, text in files.items():
    target = os.path.join(root, path)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, "w", newline="") as out:
        out.write(text)' "$scenarios.new" || fail 1 "ミッションシナリオを置けません"
  [ -e "$scenarios.new" ] || exit 0
  chmod -R a+rX,a-w "$scenarios.new" && mv "$scenarios.new" "$scenarios"
  ;;
