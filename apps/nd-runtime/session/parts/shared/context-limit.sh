# このスクリプトが起こす会話（オーガナイザー・バトラー・計画と実行の AI）の運用上限（token）。Claude Code の通常の自動要約より先に、中継が切り替える値にする。
# 自動要約の窓に 600,000 を渡す NDF（12.7.0 以降。devbasex/ai-plugins#7023）なら 450,000 にする。前の版と、版を読めないときは、
# 自動要約が約 36.7 万（1M のモデルの既定）で動くので 350,000 にする。NDF は設定 relay.context_limit と比べて小さい方を使う
context_limit() {
  local version
  version=$(ndf --version 2> /dev/null) || version=
  if [[ "$version" =~ ^ndf\ [0-9]+\.[0-9]+\.[0-9]+$ ]] && printf '%s\n' 12.7.0 "${version#ndf }" | sort -C -V; then echo 450000; else echo 350000; fi
}
