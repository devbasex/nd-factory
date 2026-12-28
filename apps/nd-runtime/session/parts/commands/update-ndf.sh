# NDF のプラグインを、公開のリポジトリの新しい版にする。続く `ndf --version` で、新しい版の実行環境も用意する
update-ndf)
  plugins=$HOME/.claude/plugins settings=$HOME/.claude/settings.json url=https://github.com/devbasex/ai-plugins.git
  if [ "$(jq -r '.["ai-plugins"].source.path // empty' "$plugins/known_marketplaces.json")" = /opt/ai-plugins ]; then
    # イメージの中の決まった版を指したままでは、新しい版が見つからない。Claude Code は、設定と違う取得元の追加を断るので、設定を先に変える
    changed=$(jq --arg url "$url" '.extraKnownMarketplaces["ai-plugins"].source = {source: "git", url: $url}' "$settings")
    printf '%s\n' "$changed" > "$settings"
    timeout 150 claude plugin marketplace add "$url" >&2
  else
    timeout 150 claude plugin marketplace update ai-plugins >&2
  fi
  # 導入の記録が managed だけなら（ndf-entry の説明）、user を指すと「入っていない」と断られる
  scope=$(jq -r 'if ([.plugins["ndf@ai-plugins"][]?.scope] | (index("managed") and (index("user") | not))) then "managed" else "user" end' "$plugins/installed_plugins.json" 2> /dev/null) || true
  timeout 120 claude plugin update ndf@ai-plugins -y --scope "${scope:-user}" >&2
  timeout 240 ndf --version
  ;;
