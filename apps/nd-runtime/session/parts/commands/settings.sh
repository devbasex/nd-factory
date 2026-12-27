# ネットワークもボリュームも渡さない一時のコンテナで、PC の設定（ユーザーと所有PC）だけが効く NDF の設定を読む（docs/nd-factory/detail/ndf-settings.md）。
# 標準入力は、PC の設定のファイルの中身 {user, pc}（無いスコープは省く）。NDF が受け取れない中身なら、その理由の JSON と終了コードを返す
settings)
  if [ "$2" = version ]; then exec ndf --version; fi
  files=$(cat)
  for scope in user pc; do
    jq -e --arg s "$scope" 'has($s)' <<< "$files" > /dev/null || continue
    code=0
    received=$(jq -j --arg s "$scope" '.[$s]' <<< "$files" | ndf settings receive --scope "$scope") || code=$?
    [ "$code" = 0 ] || { printf '%s\n' "$received"; [ "$2" = schema ] || exit "$code"; }
  done
  exec ndf settings "$2"
  ;;
