# 移ってきた作業場所の依存を入れる。start が裏で打つ
carry-deps)
  install_deps > "$carry_deps.log" 2>&1
  rm -f "$carry_deps"
  ;;
