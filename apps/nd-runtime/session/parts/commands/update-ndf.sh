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
  timeout 120 claude plugin update ndf@ai-plugins -y --scope user >&2
  timeout 240 ndf --version
  ;;
