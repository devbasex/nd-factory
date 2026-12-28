# Claude アカウントのログインの待ち（NDF が 1 段目で裏に残す claude auth login）を、2 段目まで生かしておくコンテナの本体。
# 1 段目と 2 段目は docker exec でこのコンテナへ打つ。$2 秒（ログインの期限）で終わり、コンテナごと待ちを消す
hold) exec sleep "$2" ;;
