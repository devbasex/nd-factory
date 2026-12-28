# 手元の Chrome へつなぐ CDP の口（docs/nd-factory/detail/nd-browser.md の「コンテナの中の口」）。nd ランタイムがつないだ接続 $2 ごとに docker exec -i で 1 本打つ。
browser-port)
  run_runtime browser-port "${2:?}"
  ;;
