# 止まった実行 $3（Issue の番号）の続きを、止まった工程から流す
run)
  dir=$(clone_dir "$2")
  cd "$dir"
  with_secrets ndf run "$3" --detach > "$work/.nd/run.log" 2>&1 || fail 1 "$(tail -c 800 "$work/.nd/run.log")"
  forget_problem "$dir" "$3"
  ;;
