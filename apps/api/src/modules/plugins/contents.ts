import { PLUGIN_BYTES_MAX, PLUGIN_CONTENTS_MAX, pluginName } from "@nd-factory/contracts/plugins";
import type { PluginRow } from "@nd-factory/contracts/rows/users";
import { GithubContentsError } from "../projects/github-app.ts";
import type { RepositoryReader } from "./repository.ts";

// 1 つのコミットの SHA にあるプラグインか Skill の、名前と中身の一覧（docs/nd-factory/plugins.md の「追加の前に見せるもの」）。
// 置き場と書き方は、Claude Code の plugin.json の決まり（https://code.claude.com/docs/en/plugins-reference）に従う

type Content = PluginRow["contents"][number];
type Kind = Content["kind"];
export type FoundPlugin = Pick<PluginRow, "name" | "kind" | "contents">;
type Problem = "plugin_invalid" | "plugin_too_large";
type File = { readonly sha: string; readonly size: number };

// 読む設定のファイル（plugin.json・hooks.json など）の、1 つの大きさと数の上限
const CONFIG_BYTES_MAX = 1024 * 1024;
const CONFIG_FILES_MAX = 20;
const NAME_MAX = 200;
const SYMLINK_MODE = "120000";
// Claude Code が中身を読む、決まった置き場。ここがシンボリックリンクだと、一覧に出ない中身が動きうるので受けない
const COMPONENT_ROOTS: ReadonlySet<string> = new Set([".claude-plugin", "skills", "commands", "agents", "hooks", "monitors", "bin", ".mcp.json", ".lsp.json", "SKILL.md"]);

class PluginProblem extends Error {
  readonly problem: Problem;
  constructor(problem: Problem) {
    super(problem);
    this.problem = problem;
  }
}

const recordOf = (value: unknown): Readonly<Record<string, unknown>> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const listOf = (value: unknown): readonly unknown[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);
const baseOf = (path: string): string => path.split("/").at(-1) ?? path;
// 宣言の中の ./ で始まるパスを、プラグインの根からのパスにする。根は空の文字列
const placeOf = (declared: string): string => declared.replace(/^\.(?:\/|$)/, "").replace(/\/+$/, "");
const under = (dir: string, path: string): boolean => dir === "" || path.startsWith(`${dir}/`);

async function filesAt(reader: RepositoryReader, path: string, commitSha: string): Promise<ReadonlyMap<string, File>> {
  const commit = await reader.get(`/git/commits/${commitSha}`);
  const tree = await reader.get(`/git/trees/${String(recordOf(commit["tree"])["sha"])}?recursive=1`);
  if (!Array.isArray(tree["tree"])) throw new Error("GitHub のファイルの一覧の形が違う");
  // 一覧が途中で切れると、中身の一覧に出ないものが残る
  if (tree["truncated"] === true) throw new PluginProblem("plugin_too_large");
  const files = new Map<string, File>();
  let bytes = 0;
  for (const entry of tree["tree"].map(recordOf)) {
    const full = String(entry["path"]);
    if (entry["type"] !== "blob" || !under(path, full)) continue;
    const inside = path === "" ? full : full.slice(path.length + 1);
    if (entry["mode"] === SYMLINK_MODE && COMPONENT_ROOTS.has(inside.split("/")[0]!)) throw new PluginProblem("plugin_invalid");
    const size = Number(entry["size"] ?? 0);
    bytes += size;
    files.set(inside, { sha: String(entry["sha"]), size });
  }
  if (bytes > PLUGIN_BYTES_MAX) throw new PluginProblem("plugin_too_large");
  return files;
}

async function pluginAt(reader: RepositoryReader, repository: string, path: string, commitSha: string): Promise<FoundPlugin> {
  const files = await filesAt(reader, path, commitSha);
  let opened = 0;
  // 無いか JSON でなければ null
  const json = async (place: string): Promise<unknown> => {
    const file = files.get(place);
    if (file === undefined) return null;
    if (file.size > CONFIG_BYTES_MAX || (opened += 1) > CONFIG_FILES_MAX) throw new PluginProblem("plugin_too_large");
    const { content } = await reader.get(`/git/blobs/${file.sha}`);
    if (typeof content !== "string") throw new Error("GitHub のファイルの形が違う");
    try {
      return JSON.parse(Buffer.from(content, "base64").toString("utf8")) as unknown;
    } catch {
      return null;
    }
  };

  if (!files.has(".claude-plugin/plugin.json")) {
    if (!files.has("SKILL.md")) throw new PluginProblem("plugin_invalid");
    // 単独の Skill は、フォルダの名前が Skill の名前になる。nd ランタイムが、同じ名前のプラグインに包む
    const name = pluginName.safeParse(baseOf(path === "" ? repository : path).toLowerCase());
    if (!name.success) throw new PluginProblem("plugin_invalid");
    return { name: name.data, kind: "skill", contents: [{ kind: "skill", name: name.data }] };
  }

  const manifest = recordOf(await json(".claude-plugin/plugin.json"));
  const name = pluginName.safeParse(manifest["name"]);
  if (!name.success) throw new PluginProblem("plugin_invalid");
  const found = new Map<string, Content>();
  const add = (kind: Kind, names: readonly string[]) => {
    for (const each of names) if (each !== "") found.set(`${kind}/${each}`, { kind, name: each.slice(0, NAME_MAX) });
  };

  // Skill。決まった置き場に、宣言した置き場を足す
  const skillsIn = (dir: string) => [...files.keys()].filter((file) => baseOf(file) === "SKILL.md" && under(dir, file) && file.slice(dir === "" ? 0 : dir.length + 1).split("/").length <= 2);
  const skillName = (file: string) => file.split("/").at(-2) ?? name.data;
  add("skill", skillsIn("skills").map(skillName));
  for (const declared of listOf(manifest["skills"]).map(String)) {
    const inside = skillsIn(placeOf(declared));
    add("skill", inside.length === 0 ? [declared] : inside.map(skillName));
  }
  if (files.has("SKILL.md") && found.size === 0) add("skill", [name.data]);

  // コマンドとエージェント。宣言があれば、決まった置き場の代わりになる
  for (const [kind, key] of [["command", "commands"], ["agent", "agents"]] as const) {
    for (const declared of manifest[key] === undefined ? [`./${key}`] : listOf(manifest[key])) {
      if (typeof declared !== "string") {
        add(kind, Object.keys(recordOf(declared)));
        continue;
      }
      const place = placeOf(declared);
      const inside = [...files.keys()].filter((file) => file.endsWith(".md") && (file === place || under(place, file)));
      add(kind, inside.length === 0 && manifest[key] !== undefined ? [declared] : inside.map((file) => baseOf(file).slice(0, -".md".length)));
    }
  }

  // 決まった置き場のファイルと、宣言（ファイルか、その場に書いた設定）を合わせて読む。読めないファイルは、あることが分かるようにパスを出す
  const merged = async (standard: string, declared: unknown, take: (config: unknown, isInline: boolean) => boolean, kind: Kind) => {
    for (const source of [...(files.has(standard) ? [standard] : []), ...listOf(declared)]) {
      const config = typeof source === "string" ? await json(placeOf(source)) : source;
      if (!take(config, typeof source !== "string")) add(kind, [String(typeof source === "string" ? source : standard)]);
    }
  };
  const takeKeys = (kind: Kind, wrapper: string) => (config: unknown): boolean => {
    const map = recordOf(config);
    add(kind, Object.keys(recordOf(map[wrapper] ?? map)));
    return config !== null;
  };
  await merged("hooks/hooks.json", manifest["hooks"], (config, isInline) => {
    const { hooks, modules } = recordOf(config);
    add("mod", listOf(modules).map(String));
    add("hook", Object.keys(recordOf(isInline ? config : hooks)));
    return isInline || hooks !== undefined || modules !== undefined;
  }, "hook");
  await merged(".mcp.json", manifest["mcpServers"], takeKeys("mcp_server", "mcpServers"), "mcp_server");
  await merged(".lsp.json", manifest["lspServers"], takeKeys("lsp_server", "lspServers"), "lsp_server");

  const monitors = recordOf(manifest["experimental"])["monitors"] ?? manifest["monitors"] ?? (files.has("monitors/monitors.json") ? "monitors/monitors.json" : []);
  const watched = typeof monitors === "string" ? await json(placeOf(monitors)) : monitors;
  add("monitor", Array.isArray(watched) ? watched.map((each) => String(recordOf(each)["name"] ?? "monitor")) : [typeof monitors === "string" ? monitors : "monitor"]);
  add("executable", [...files.keys()].filter((file) => under("bin", file)).map((file) => file.slice("bin/".length)));

  if (found.size > PLUGIN_CONTENTS_MAX) throw new PluginProblem("plugin_too_large");
  return { name: name.data, kind: "plugin", contents: [...found.values()] };
}

/** 読めなければ理由のコードを返す。GitHub の呼び出しの上限に当たったら GithubContentsError を投げる */
export async function readPlugin(reader: RepositoryReader, repository: string, path: string, commitSha: string): Promise<FoundPlugin | Problem> {
  try {
    return await pluginAt(reader, repository, path, commitSha);
  } catch (error) {
    if (error instanceof PluginProblem) return error.problem;
    // リポジトリは読めているので、その SHA が無い
    if (error instanceof GithubContentsError && error.cause === "access") return "plugin_invalid";
    throw error;
  }
}
