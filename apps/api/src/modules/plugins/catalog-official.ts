import { pluginName, pluginPath, RESERVED_PLUGIN_NAMES } from "@nd-factory/contracts/plugins";
import { commitSha, githubRepo } from "@nd-factory/contracts/values";
import type { CatalogEntry } from "./catalog.ts";
import { headOf, placeOf, recordOf } from "./contents.ts";
import type { RepositoryReader } from "./repository.ts";

// 検索の元のうち、Anthropic の公式の一覧（docs/nd-factory/plugin-catalog.md）。
// marketplace.json の形は https://code.claude.com/docs/en/plugin-marketplaces に従う

export const OFFICIAL_REPOSITORY = "anthropics/claude-plugins-official";
const LIST_FILE = ".claude-plugin/marketplace.json";
const TEXT_MAX = 2000;
const GITHUB_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/;

// 一覧の側に書かれた中身。フォルダを読むだけでは見えず、置いても動かないので、あるものは出さない
const CONTENT_KEYS = ["skills", "commands", "agents", "hooks", "mcpServers", "lspServers", "monitors", "experimental", "userConfig"];

// 入れる所。GitHub に無いもの・取得のときにコマンドを動かすもの・コミットの SHA が決まっていないものは null
function placeIn(source: unknown, headSha: string): CatalogEntry["place"] {
  // 文字列は、一覧のリポジトリの中のフォルダ。一覧と同じコミットに固定する
  if (typeof source === "string") return source.startsWith("./") ? checked(OFFICIAL_REPOSITORY, source, headSha) : null;
  const { source: kind, url, repo, path, sha } = recordOf(source);
  if (kind === "github") return checked(repo, path, sha);
  if (kind !== "url" && kind !== "git-subdir") return null;
  // git-subdir の url は、owner/name だけでも書ける
  const named = String(url);
  return checked(GITHUB_URL.exec(named)?.[1] ?? (kind === "git-subdir" ? named : null), path, sha);
}

function checked(repository: unknown, path: unknown, sha: unknown): CatalogEntry["place"] {
  const [repo, folder, commit] = [githubRepo.safeParse(repository), pluginPath.safeParse(placeOf(String(path ?? ""))), commitSha.safeParse(sha)];
  return repo.success && folder.success && commit.success ? { repository: repo.data, path: folder.data, commit_sha: commit.data } : null;
}

function entryOf(plugin: Readonly<Record<string, unknown>>, headSha: string): CatalogEntry | null {
  const name = pluginName.safeParse(plugin["name"]);
  const place = placeIn(plugin["source"], headSha);
  if (!name.success || RESERVED_PLUGIN_NAMES.includes(name.data) || place === null) return null;
  // strict が偽なら、一覧の側の書き方が中身のすべてになる
  if (plugin["strict"] === false || CONTENT_KEYS.some((key) => plugin[key] !== undefined)) return null;
  const text = (value: unknown) => ({ en: typeof value === "string" ? value.slice(0, TEXT_MAX) : "", ja: null });
  return { source: "official", name: name.data, title: text(plugin["displayName"] ?? name.data), description: text(plugin["description"]), kind: "plugin", place };
}

/** 今の先頭のコミットの一覧を読み、足せるものだけを返す。読めないか形が違えば投げる */
export async function officialEntries(reader: RepositoryReader): Promise<readonly CatalogEntry[]> {
  const headSha = await headOf(reader);
  const { content } = await reader.get(`/contents/${LIST_FILE}?ref=${headSha}`);
  const { plugins } = recordOf(JSON.parse(Buffer.from(String(content), "base64").toString("utf8")));
  if (!Array.isArray(plugins)) throw new Error("公式の一覧の形が違う");
  const entries = new Map(plugins.flatMap((plugin) => entryOf(recordOf(plugin), headSha) ?? []).map((entry) => [entry.name, entry]));
  // 1 件も読めないのは、一覧の形が変わったとき。前の写しを空で置き換えない
  if (entries.size === 0) throw new Error("公式の一覧に、足せるものが 1 件も無い");
  return [...entries.values()];
}
