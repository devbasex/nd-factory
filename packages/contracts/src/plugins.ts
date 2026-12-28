import { z } from "zod";

// アカウントに入れるプラグインと Skill（docs/nd-factory/plugins.md）の、名前とリポジトリの中の場所の決まり。API と nd ランタイムが同じ決まりを読む

// 1 人が入れられる数の上限（「1 つを置くまで」）
export const PLUGINS_MAX = 50;

// 1 つの大きさの上限（20 MB）と、中身の一覧に載せる数の上限
export const PLUGIN_BYTES_MAX = 20 * 1024 * 1024;
export const PLUGIN_CONTENTS_MAX = 500;

// 1 つを取得して PC の置き場に残すもの（Git の pack）の大きさの上限。中身の上限に、フォルダの一覧と圧縮の手間の分（1 MB）を足す
export const PLUGIN_PACK_BYTES_MAX = PLUGIN_BYTES_MAX + 1024 * 1024;

// 名前の形。小文字の英数字を 1 つの - でつなぐ。セッションのコンテナのフォルダの名前になるので、. で始まる名前・区切りの / ・大文字と小文字だけの違いを通さない
export const pluginName = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

// 渡さない名前（「名前の重なり」）。NDF と、nd-factory が渡すプラグイン（data/mission-scenarios/.claude-plugin/plugin.json の name）。
// Claude Code は --plugin-dir の同じ名前のもので黙って置き換えるので、選んでも届けない
export const RESERVED_PLUGIN_NAMES: readonly string[] = ["ndf", "nd-factory"];

// リポジトリの中のフォルダ。根は空の文字列。先頭と末尾の /・空の区切り・. と .. の区切りを通さない
export const pluginPath = z.string().max(500).regex(/^(?:(?!\.{1,2}(?:\/|$))[^/\\\p{Cc}]+(?:\/(?!\.{1,2}(?:\/|$))[^/\\\p{Cc}]+)*)?$/u);
