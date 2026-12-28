# root で打つ。`ndf` の入口を、入っている NDF のプラグインを呼ぶものに置き換える。イメージに入れた版を直に指すと、プラグインを新しくしても
# 古い版が動き、中継も「動いている導入先と一致する導入が無い」と自分の更新を飛ばす（#810）。プラグインが読めなければ、イメージの版を呼ぶ
# 導入の記録の範囲は、ふだんは user で、管理の設定（shared/plugins.sh の plugin_settings）が ndf を有効にすると Claude Code が managed に変える。
# 両方あれば、後に更新した方を呼ぶ
ndf-entry)
  entry=${ND_NDF_ENTRY:-/usr/local/bin/ndf}
  cat > "$entry.new" << 'EOF'
#!/bin/sh
root=$(jq -r '[.plugins["ndf@ai-plugins"][]? | select(.scope == "user" or .scope == "managed")] | max_by(.lastUpdated // "") | .installPath // empty' "$HOME/.claude/plugins/installed_plugins.json" 2> /dev/null)
[ -x "$root/bin/ndf" ] || root=/opt/ai-plugins/plugins/ndf
exec "$root/bin/ndf" "$@"
EOF
  chmod 755 "$entry.new" && mv -f "$entry.new" "$entry"
  ;;
