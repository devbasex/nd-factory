import { z } from "zod";

// アカウントに入れるプラグインと Skill（docs/nd-factory/plugins.md）の、名前とリポジトリの中の場所の決まり。API と nd ランタイムが同じ決まりを読む

// 1 人が入れられる数の上限（「1 つを置くまで」）
export const PLUGINS_MAX = 50;

// 1 つの大きさの上限（20 MB）と、中身の一覧に載せる数の上限
export const PLUGIN_BYTES_MAX = 20 * 1024 * 1024;
export const PLUGIN_CONTENTS_MAX = 500;

// リポジトリを 1 回読んで、追加の前に見せるフォルダの数の上限。超えた分は数だけを返すので、パスで絞って読む
export const PLUGIN_FOLDERS_MAX = 50;

// 足せない理由（「追加の前に見せるもの」と、plugin-trials.md の「実在のプラグインを読み取り専用のフォルダから動かす」）。plugin_catalog.get はフォルダごとに返し、plugins.create と plugins.update は断る理由にする
export const PLUGIN_PROBLEMS = [
  // 読める plugin.json か SKILL.md が無い・名前の形が違う・決まった置き場がシンボリックリンク
  "plugin_invalid",
  "plugin_too_large",
  "reserved_name",
  // MCP サーバーが、起動のときに自分のフォルダへ依存を入れる。置いたフォルダは読み取り専用なので動かない
  "plugin_needs_writable_folder",
  // 必須の秘密の値を、プラグインの設定の欄に入れさせる。値の置き場はシークレットだけにする
  "plugin_needs_secret_setting",
] as const;
export type PluginProblem = (typeof PLUGIN_PROBLEMS)[number];

// セッションに置けなかった理由の種類（「1 つを置くまで」）: 取得できない・中身が決まりに合わない・置けない
export const PLUGIN_UNPLACED_REASONS = ["not_fetched", "refused", "not_placed"] as const;
export type PluginUnplacedReason = (typeof PLUGIN_UNPLACED_REASONS)[number];

// 1 つを取得して PC の置き場に残すもの（Git の pack）の大きさの上限。中身の上限に、フォルダの一覧と圧縮の手間の分（1 MB）を足す
export const PLUGIN_PACK_BYTES_MAX = PLUGIN_BYTES_MAX + 1024 * 1024;

// marketplace.json の側だけに中身の一覧があるプラグインの、plugin.json にする文字列（「1 つを置くまで」の 3）。
// 表の map は項目の順を保たないので、置いたものの印が変わらないよう、文字列のまま運ぶ。公式の一覧の最大は約 600 文字（2026-12-29）
export const pluginManifest = z.string().min(1).max(4096);

// 名前の形。小文字の英数字を 1 つの - でつなぐ。セッションのコンテナのフォルダの名前になるので、. で始まる名前・区切りの / ・大文字と小文字だけの違いを通さない
export const pluginName = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

// MCP Registry のサーバーの名前（<名前空間>/<名前>。https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json の name）
export const mcpServerName = z.string().min(3).max(200).regex(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);

// URL でつなぐ MCP サーバーの、つなぐ先。{名前} を含むものは、人が値を埋めるまでつなぐ先が決まらないので通さない
export const mcpServerUrl = z.url({ protocol: /^https$/ }).max(2000).regex(/^https:\/\/[^\s{}]+$/);

// 渡さない名前（「名前の重なり」）。NDF と、nd-factory が渡すプラグイン（data/mission-scenarios/.claude-plugin/plugin.json の name）。
// Claude Code は --plugin-dir の同じ名前のもので黙って置き換えるので、選んでも届けない
export const RESERVED_PLUGIN_NAMES: readonly string[] = ["ndf", "nd-factory"];

// リポジトリの中のフォルダ。根は空の文字列。先頭と末尾の /・空の区切り・. と .. の区切りを通さない
export const pluginPath = z.string().max(500).regex(/^(?:(?!\.{1,2}(?:\/|$))[^/\\\p{Cc}]+(?:\/(?!\.{1,2}(?:\/|$))[^/\\\p{Cc}]+)*)?$/u);
