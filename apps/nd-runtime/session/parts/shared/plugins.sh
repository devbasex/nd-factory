# 本人が入れたプラグインと Skill（docs/nd-factory/plugins.md の「届け方」）。下の plugins-keep と plugin-place の手順が root で置き、`claude` の手順が、
# 人が会話する Claude Code にだけ --plugin-dir で渡す。中の利用者は読むだけ。フィーチャートグル plugins が Off の間は、フォルダごと無い
plugins=${ND_PLUGINS:-/opt/nd-session/plugins}
# 置いたものの、リポジトリ・パス・SHA。プラグインのフォルダの中には書かず、隣に置く
plugin_marks=${ND_PLUGIN_MARKS:-/opt/nd-session/plugin-marks}
# ndf と同じ名前のフォルダを Claude Code の側でも読ませない、管理の設定（plugins.md の「名前の重なり」）
plugin_settings=${ND_PLUGIN_SETTINGS:-/etc/claude-code/managed-settings.d/50-nd-plugins.json}
