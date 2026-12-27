# root で打つ。`ndf` の入口を、入っている NDF のプラグインを呼ぶものに置き換える。イメージに入れた版を直に指すと、プラグインを新しくしても
# 古い版が動き、中継も「動いている導入先と一致する導入が無い」と自分の更新を飛ばす（#810）。プラグインが読めなければ、イメージの版を呼ぶ
ndf-entry)
  entry=${ND_NDF_ENTRY:-/usr/local/bin/ndf}
  cat > "$entry.new" << 'EOF'
#!/bin/sh
root=$(jq -r '.plugins["ndf@ai-plugins"][]? | select(.scope == "user") | .installPath' "$HOME/.claude/plugins/installed_plugins.json" 2> /dev/null)
[ -x "$root/bin/ndf" ] || root=/opt/ai-plugins/plugins/ndf
exec "$root/bin/ndf" "$@"
EOF
  chmod 755 "$entry.new" && mv -f "$entry.new" "$entry"
  ;;
