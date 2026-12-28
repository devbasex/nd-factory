# root の一時のコンテナで、$2 にマウントした作業場所のボリュームを、イメージの始めの中身にする。別の PC からコピーを戻す前に打つ（session-move.md の「移した先での戻し方」）。
# 前の作業場所は、使わずに .nd/earlier/<時刻>/ へよけて残す。前の回が戻している途中で終わっていれば（印 carry-arriving がある）、その中身は消す
fresh-work)
  at=${2:?}
  arriving=$at/.nd/carry-arriving
  if [ -e "$arriving" ]; then
    find "$at" -mindepth 1 -maxdepth 1 ! -name .nd -exec rm -rf {} +
    find "$at/.nd" -mindepth 1 -maxdepth 1 ! -name earlier ! -name carry-arriving -exec rm -rf {} +
  elif [ -n "$(ls -A "$at")" ]; then
    earlier=$at/.nd/earlier/$(date -u +%Y%m%dT%H%M%SZ)
    mkdir -p "$earlier/.nd"
    find "$at" -mindepth 1 -maxdepth 1 ! -name .nd -exec mv -t "$earlier" {} +
    find "$at/.nd" -mindepth 1 -maxdepth 1 ! -name earlier -exec mv -t "$earlier/.nd" {} +
    chown --reference="$at" "$at/.nd/earlier" "$earlier" "$earlier/.nd"
  fi
  mkdir -p "$at/.nd"
  touch "$arriving"
  cp -a "$work/." "$at/"
  ;;
