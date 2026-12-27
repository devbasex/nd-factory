# 前のセッションの引継ぎ文書（標準入力）を、リポジトリ $2 の clone の .ndf/handoff/$3.md に置く（session-handoffs.md の「置く決まり」）。
# 会話の利用者の権限で打つ。同じ名前のファイルがあれば上書きしない。始める段階はやり直すことがあり、新しい会話が書き直した文書を消さないため
handoff)
  case $3 in '' | .* | */*) fail 1 "引継ぎ文書の名前が違います" ;; esac
  dir="$(clone_dir "$2")/.ndf/handoff"
  mkdir -p "$dir" || fail 1 "引継ぎ文書の置き場を作れません"
  if [ -e "$dir/$3.md" ]; then cat > /dev/null; exit 0; fi
  (set -o noclobber; cat > "$dir/$3.md") || fail 1 "引継ぎ文書を置けません"
  ;;
