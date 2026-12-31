import { type Capacity, capacityFor, type CapacityUnit } from "@nd-factory/contracts/capacity";
import { PLUGIN_BYTES_MAX, PLUGIN_CONTENTS_MAX, PLUGIN_FOLDERS_MAX, type PluginProblem, pluginName, pluginPath, RESERVED_PLUGIN_NAMES } from "@nd-factory/contracts/plugins";
import { secretName } from "@nd-factory/contracts/rows/secrets";
import type { PluginRow } from "@nd-factory/contracts/rows/users";
import { GithubContentsError } from "../projects/github-app.ts";
import type { RepositoryReader } from "./repository.ts";

// 1 つのコミットの SHA にあるプラグインか Skill の、名前と中身の一覧（docs/nd-factory/plugins.md の「追加の前に見せるもの」）。
// 置き場と書き方は、Claude Code の plugin.json の決まり（https://code.claude.com/docs/en/plugins-reference）に従う

type Content = PluginRow["contents"][number];
type Kind = Content["kind"];
export type FoundPlugin = Pick<PluginRow, "name" | "kind" | "contents" | "manifest">;
/** コミットの SHA から、一覧の側だけに中身のあるフォルダのパスと、plugin.json にする文字列を引く */
export type ListedManifests = (commitSha: string) => Promise<ReadonlyMap<string, string>>;
// 追加の前に見せるもの。足せないものは problem に理由を持つ
type ShownPlugin = Omit<FoundPlugin, "manifest"> & { readonly secret_names: readonly string[]; readonly mcp_hosts: readonly string[]; readonly problem: PluginProblem | null };
type UnreadPlugin = { readonly name: null; readonly kind: null; readonly contents: readonly []; readonly secret_names: readonly []; readonly mcp_hosts: readonly []; readonly problem: PluginProblem };
type Folder = { readonly path: string } & (ShownPlugin | UnreadPlugin);
type Entry = { readonly path: string; readonly sha: string; readonly size: number; readonly mode: string };
type File = Pick<Entry, "sha" | "size">;

// 読む設定のファイル（plugin.json・hooks.json など）の、1 つの大きさと数の上限
const CONFIG_BYTES_MAX = 1024 * 1024;
const CONFIG_FILES_MAX = 20;
const NAME_MAX = 200;
const SYMLINK_MODE = "120000";
const MANIFEST = ".claude-plugin/plugin.json";
const SKILL_FILE = "SKILL.md";
// Claude Code が中身を読む、決まった置き場。ここがシンボリックリンクだと、一覧に出ない中身が動きうるので受けない
const COMPONENT_ROOTS: ReadonlySet<string> = new Set([".claude-plugin", "skills", "commands", "agents", "hooks", "monitors", "bin", ".mcp.json", ".lsp.json", SKILL_FILE]);

/** 足せないもの。大きすぎるときは、今の値・上限・減らし方を持つ */
export class UnreadablePlugin extends Error {
  readonly problem: PluginProblem;
  readonly capacity: Capacity | undefined;
  constructor(problem: PluginProblem, capacity?: Capacity) {
    super(problem);
    this.problem = problem;
    this.capacity = capacity;
  }
}

const tooLarge = (now: number, limit: number, unit: CapacityUnit<"plugin_too_large">) => new UnreadablePlugin("plugin_too_large", capacityFor("plugin_too_large", now, limit, unit));

export const recordOf = (value: unknown): Readonly<Record<string, unknown>> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const listOf = (value: unknown): readonly unknown[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);
const baseOf = (path: string): string => path.split("/").at(-1) ?? path;
// 宣言の中の ./ で始まるパスを、プラグインの根からのパスにする。根は空の文字列
export const placeOf = (declared: string): string => declared.replace(/^\.(?:\/|$)/, "").replace(/\/+$/, "");
const under = (dir: string, path: string): boolean => dir === "" || path.startsWith(`${dir}/`);

// MCP サーバーの設定の ${名前} と ${名前:-初めの値}
const REFERENCE = /\$\{(\w+)(?::-([^}]*))?\}/g;
// Claude Code かコンテナが値を持つので、シークレットではない。GITHUB_TOKEN など、登録できない名前の秘密は出す
const AMBIENT_NAMES: ReadonlySet<string> = new Set(["CLAUDE_PLUGIN_ROOT", "CLAUDE_PLUGIN_DATA", "CLAUDE_PROJECT_DIR", "HOME", "PATH", "PWD", "USER"]);

const secretNamesOf = (servers: readonly unknown[]): string[] =>
  [...new Set([...JSON.stringify(servers).matchAll(REFERENCE)].map(([, name = ""]) => name).filter((name) => !AMBIENT_NAMES.has(name) && secretName.safeParse(name).success))].sort();

// URL のうち、ホストの名前だけを出す（利用者の名前・パス・クエリには秘密の値がありうる）。ホストが環境変数で決まるなら ${名前} のまま出す
function hostOf(url: string): string | null {
  const names: string[] = [];
  const filled = url.replace(REFERENCE, (_, name: string, initial?: string) => initial || `nd-ref-${names.push(name) - 1}-`);
  for (const text of [filled, `https://${filled}`]) {
    const host = URL.canParse(text) ? new URL(text).hostname : "";
    if (host !== "") return host.replace(/nd-ref-(\d+)-/g, (label, at: string) => (names[Number(at)] === undefined ? label : `\${${names[Number(at)]}}`)).slice(0, NAME_MAX);
  }
  return null;
}
const hostsOf = (servers: readonly Readonly<Record<string, unknown>>[]): string[] =>
  [...new Set(servers.flatMap(({ url }) => (typeof url === "string" ? [hostOf(url)] : [])))].filter((host) => host !== null).sort();

const RUNNER = /\b(?:npm|pnpm|yarn|bun)\b/;
const INSTALL = /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|ci|add)\b(?!.*\s(?:-g|--global)\b)/;

// 起動のたびに、自分のフォルダへ依存を入れる MCP サーバーか。置いたフォルダは読み取り専用なので起動できない（docs/nd-factory/plugin-trials.md の「実在のプラグインを読み取り専用のフォルダから動かす」）
const installsIntoItself = ({ command, args, cwd }: Readonly<Record<string, unknown>>, scripts: Readonly<Record<string, unknown>>): boolean => {
  const words = [command, ...listOf(args)].map(String);
  const line = words.join(" ");
  if (!`${line} ${String(cwd)}`.includes("CLAUDE_PLUGIN_ROOT")) return false;
  const ran = RUNNER.test(line) ? words.flatMap((word) => (Object.hasOwn(scripts, word) ? [String(scripts[word])] : [])) : [];
  return [line, ...ran].some((each) => INSTALL.test(each) && !each.includes("CLAUDE_PLUGIN_DATA"));
};

async function entriesAt(reader: RepositoryReader, commitSha: string): Promise<readonly Entry[]> {
  const commit = await reader.get(`/git/commits/${commitSha}`);
  const tree = await reader.get(`/git/trees/${String(recordOf(commit["tree"])["sha"])}?recursive=1`);
  if (!Array.isArray(tree["tree"])) throw new Error("GitHub のファイルの一覧の形が違う");
  // 一覧が途中で切れると、中身の一覧に出ないものが残る。全部の数は分からないので、返った件数を上限とし、今の値はそれより 1 多い下限にする
  if (tree["truncated"] === true) throw tooLarge(tree["tree"].length + 1, tree["tree"].length, "items");
  return tree["tree"].map(recordOf).flatMap((entry) => (entry["type"] === "blob" ? [{ path: String(entry["path"]), sha: String(entry["sha"]), size: Number(entry["size"] ?? 0), mode: String(entry["mode"]) }] : []));
}

function filesIn(entries: readonly Entry[], path: string): ReadonlyMap<string, File> {
  const files = new Map<string, File>();
  let bytes = 0;
  for (const { path: full, sha, size, mode } of entries) {
    if (!under(path, full)) continue;
    const inside = path === "" ? full : full.slice(path.length + 1);
    if (mode === SYMLINK_MODE && COMPONENT_ROOTS.has(inside.split("/")[0]!)) throw new UnreadablePlugin("plugin_invalid");
    bytes += size;
    files.set(inside, { sha, size });
  }
  if (bytes > PLUGIN_BYTES_MAX) throw tooLarge(bytes, PLUGIN_BYTES_MAX, "bytes");
  return files;
}

// フォルダに plugin.json があれば、それだけを使う。一覧の側の中身は引かない
const listedFor = async (entries: readonly Entry[], path: string, commitSha: string, listed: ListedManifests): Promise<ReadonlyMap<string, string>> =>
  entries.some((entry) => entry.path === (path === "" ? MANIFEST : `${path}/${MANIFEST}`)) ? new Map() : await listed(commitSha);

type ReadJson = (place: string) => Promise<unknown>;

/** 設定のファイルを JSON として読む関数。無いか JSON でなければ null。読んだ数は、1 つのプラグインの間で数える */
function jsonReader(reader: RepositoryReader, files: ReadonlyMap<string, File>): ReadJson {
  let opened = 0;
  return async (place) => {
    const file = files.get(place);
    if (file === undefined) return null;
    if (file.size > CONFIG_BYTES_MAX) throw tooLarge(file.size, CONFIG_BYTES_MAX, "bytes");
    if ((opened += 1) > CONFIG_FILES_MAX) throw tooLarge(opened, CONFIG_FILES_MAX, "items");
    const { content } = await reader.get(`/git/blobs/${file.sha}`);
    if (typeof content !== "string") throw new Error("GitHub のファイルの形が違う");
    try {
      return JSON.parse(Buffer.from(content, "base64").toString("utf8")) as unknown;
    } catch {
      return null;
    }
  };
}

function nameFrom(value: unknown): string {
  const name = pluginName.safeParse(value);
  if (!name.success) throw new UnreadablePlugin("plugin_invalid");
  return name.data;
}

// 単独の Skill は、フォルダの名前が Skill の名前になる。nd ランタイムが、同じ名前のプラグインに包む
function loneSkill(repository: string, path: string): ShownPlugin {
  const name = nameFrom(baseOf(path === "" ? repository : path).toLowerCase());
  return { name, kind: "skill", contents: [{ kind: "skill", name }], secret_names: [], mcp_hosts: [], problem: RESERVED_PLUGIN_NAMES.includes(name) ? "reserved_name" : null };
}

type Manifest = Readonly<Record<string, unknown>>;
// 中身を集める途中のプラグイン。add は、見つけた順に、重なりを除いて一覧へ足す
type Source = { readonly name: string; readonly manifest: Manifest; readonly files: ReadonlyMap<string, File>; readonly json: ReadJson; readonly found: Map<string, Content>; readonly add: (kind: Kind, names: readonly string[]) => void };

function sourceOf(name: string, manifest: Manifest, files: ReadonlyMap<string, File>, json: ReadJson): Source {
  const found = new Map<string, Content>();
  const add = (kind: Kind, names: readonly string[]) => {
    for (const each of names) if (each !== "") found.set(`${kind}/${each}`, { kind, name: each.slice(0, NAME_MAX) });
  };
  return { name, manifest, files, json, found, add };
}

// Skill。決まった置き場に、宣言した置き場を足す
function addSkills({ name, manifest, files, found, add }: Source): void {
  const skillsIn = (dir: string) => [...files.keys()].filter((file) => baseOf(file) === SKILL_FILE && under(dir, file) && file.slice(dir === "" ? 0 : dir.length + 1).split("/").length <= 2);
  const skillName = (file: string) => file.split("/").at(-2) ?? name;
  add("skill", skillsIn("skills").map(skillName));
  for (const declared of listOf(manifest["skills"]).map(String)) {
    const inside = skillsIn(placeOf(declared));
    add("skill", inside.length === 0 ? [declared] : inside.map(skillName));
  }
  if (files.has(SKILL_FILE) && found.size === 0) add("skill", [name]);
}

// コマンドとエージェント。宣言があれば、決まった置き場の代わりになる
function addMarkdowns({ manifest, files, add }: Source, kind: Kind, key: "commands" | "agents"): void {
  const isDeclared = manifest[key] !== undefined;
  for (const declared of isDeclared ? listOf(manifest[key]) : [`./${key}`]) {
    if (typeof declared !== "string") {
      add(kind, Object.keys(recordOf(declared)));
      continue;
    }
    const place = placeOf(declared);
    const inside = [...files.keys()].filter((file) => file.endsWith(".md") && (file === place || under(place, file)));
    add(kind, inside.length === 0 && isDeclared ? [declared] : inside.map((file) => baseOf(file).slice(0, -".md".length)));
  }
}

// take は、読んだ設定から中身を足し、読めたかを返す
type Config = { readonly kind: Kind; readonly standard: string; readonly key: string; readonly take: (config: unknown, isInline: boolean) => boolean };

// 決まった置き場のファイルと、宣言（ファイルか、その場に書いた設定）を合わせて読む。読めないファイルは、あることが分かるようにパスを出す
async function addConfigs({ manifest, files, json, add }: Source, { kind, standard, key, take }: Config): Promise<void> {
  for (const source of [...(files.has(standard) ? [standard] : []), ...listOf(manifest[key])]) {
    const isInline = typeof source !== "string";
    const config = isInline ? source : await json(placeOf(source));
    if (!take(config, isInline)) add(kind, [isInline ? standard : source]);
  }
}

const addHooks = (source: Source): Promise<void> =>
  addConfigs(source, {
    kind: "hook",
    standard: "hooks/hooks.json",
    key: "hooks",
    take: (config, isInline) => {
      const { hooks, modules } = recordOf(config);
      source.add("mod", listOf(modules).map(String));
      source.add("hook", Object.keys(recordOf(isInline ? config : hooks)));
      return isInline || hooks !== undefined || modules !== undefined;
    },
  });

/** MCP か LSP のサーバーを足し、その設定を返す */
async function addServers(source: Source, kind: "mcp_server" | "lsp_server", standard: string, key: "mcpServers" | "lspServers"): Promise<readonly Manifest[]> {
  const servers: Manifest[] = [];
  await addConfigs(source, {
    kind,
    standard,
    key,
    take: (config) => {
      const map = recordOf(config);
      const named = recordOf(map[key] ?? map);
      servers.push(...Object.values(named).map(recordOf));
      source.add(kind, Object.keys(named));
      return config !== null;
    },
  });
  return servers;
}

async function addMonitors({ manifest, files, json, add }: Source): Promise<void> {
  const standard = "monitors/monitors.json";
  const monitors = recordOf(manifest["experimental"])["monitors"] ?? manifest["monitors"] ?? (files.has(standard) ? standard : []);
  const watched = typeof monitors === "string" ? await json(placeOf(monitors)) : monitors;
  add("monitor", Array.isArray(watched) ? watched.map((each) => String(recordOf(each)["name"] ?? "monitor")) : [typeof monitors === "string" ? monitors : "monitor"]);
}

async function problemOf({ name, manifest, json }: Source, servers: readonly Manifest[]): Promise<PluginProblem | null> {
  if (RESERVED_PLUGIN_NAMES.includes(name)) return "reserved_name";
  // 秘密の値の置き場はシークレットだけなので、プラグインの設定の欄に入れさせるものは足せない
  if (Object.values(recordOf(manifest["userConfig"])).map(recordOf).some(({ required, sensitive }) => required === true && sensitive === true)) return "plugin_needs_secret_setting";
  const scripts = servers.some((server) => RUNNER.test(JSON.stringify(server))) ? recordOf(recordOf(await json("package.json"))["scripts"]) : {};
  return servers.some((server) => installsIntoItself(server, scripts)) ? "plugin_needs_writable_folder" : null;
}

// listed は、一覧の側だけに中身があるときの、plugin.json にする文字列
async function pluginAt(reader: RepositoryReader, repository: string, path: string, entries: readonly Entry[], listed: string | undefined): Promise<ShownPlugin> {
  const files = filesIn(entries, path);
  const json = jsonReader(reader, files);
  const isListed = listed !== undefined && files.size > 0 && !files.has(MANIFEST);
  if (!isListed && !files.has(MANIFEST)) {
    if (!files.has(SKILL_FILE)) throw new UnreadablePlugin("plugin_invalid");
    return loneSkill(repository, path);
  }

  const manifest = recordOf(isListed ? JSON.parse(listed) : await json(MANIFEST));
  const source = sourceOf(nameFrom(manifest["name"]), manifest, files, json);
  addSkills(source);
  addMarkdowns(source, "command", "commands");
  addMarkdowns(source, "agent", "agents");
  await addHooks(source);
  const servers = await addServers(source, "mcp_server", ".mcp.json", "mcpServers");
  await addServers(source, "lsp_server", ".lsp.json", "lspServers");
  await addMonitors(source);
  source.add("executable", [...files.keys()].filter((file) => under("bin", file)).map((file) => file.slice("bin/".length)));

  if (source.found.size > PLUGIN_CONTENTS_MAX) throw tooLarge(source.found.size, PLUGIN_CONTENTS_MAX, "items");
  return { name: source.name, kind: "plugin", contents: [...source.found.values()], secret_names: secretNamesOf(servers), mcp_hosts: hostsOf(servers), problem: await problemOf(source, servers) };
}

/** 読めなければ UnreadablePlugin を返す。GitHub の呼び出しの上限に当たったら GithubContentsError を投げる */
export async function orProblem<T>(read: () => Promise<T>): Promise<T | UnreadablePlugin> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof UnreadablePlugin) return error;
    // リポジトリは読めているので、その SHA か、今の先頭のコミットが無い
    if (error instanceof GithubContentsError && error.cause === "access") return new UnreadablePlugin("plugin_invalid");
    throw error;
  }
}

/** 足せないものは、UnreadablePlugin を返す */
export const readPlugin = (reader: RepositoryReader, repository: string, path: string, commitSha: string, listed: ListedManifests): Promise<FoundPlugin | UnreadablePlugin> =>
  orProblem(async () => {
    const entries = await entriesAt(reader, commitSha);
    const manifest = (await listedFor(entries, path, commitSha, listed)).get(path);
    const { name, kind, contents, problem } = await pluginAt(reader, repository, path, entries, manifest);
    return problem === null ? { name, kind, contents, ...(manifest === undefined ? {} : { manifest }) } : new UnreadablePlugin(problem);
  });

// path の下で、plugin.json か SKILL.md のあるフォルダと、一覧の側だけに中身のあるフォルダ（listed）。プラグインの中の Skill は、そのプラグインの中身なので除く
function foldersIn(entries: readonly Entry[], path: string, listed: readonly string[]): string[] {
  const isInside = (dir: string) => dir === path || under(path, dir);
  const foldersOf = (file: string) => entries.flatMap(({ path: full }) => (full === file ? [""] : full.endsWith(`/${file}`) ? [full.slice(0, -file.length - 1)] : [])).filter(isInside);
  const plugins = new Set([...foldersOf(MANIFEST), ...listed.filter(isInside)]);
  const isInPlugin = (dir: string) => plugins.has("") || dir.split("/").some((_, k, names) => plugins.has(names.slice(0, k + 1).join("/")));
  return [...plugins, ...foldersOf(SKILL_FILE).filter((dir) => !isInPlugin(dir))].sort();
}

/** path の下のプラグインと Skill を、追加の前に見せる形で返す。commitSha が null なら、今の先頭のコミットに決める */
export const readFolders = (reader: RepositoryReader, repository: string, path: string, commitSha: string | null, listed: ListedManifests): Promise<{ readonly commit_sha: string; readonly plugins: readonly Folder[]; readonly omitted: number } | UnreadablePlugin> =>
  orProblem(async () => {
    const sha = commitSha ?? (await headOf(reader));
    const entries = await entriesAt(reader, sha);
    const manifests = await listedFor(entries, path, sha, listed);
    const found = foldersIn(entries, path, [...manifests.keys()]);
    if (found.length === 0) throw new UnreadablePlugin("plugin_invalid");
    const shown = found.filter((dir) => pluginPath.safeParse(dir).success).slice(0, PLUGIN_FOLDERS_MAX);
    const plugins = await Promise.all(shown.map(async (dir): Promise<Folder> => {
      const read = await orProblem(() => pluginAt(reader, repository, dir, entries, manifests.get(dir)));
      return { path: dir, ...(read instanceof UnreadablePlugin ? { name: null, kind: null, contents: [], secret_names: [], mcp_hosts: [], problem: read.problem } : read) };
    }));
    return { commit_sha: sha, plugins, omitted: found.length - shown.length };
  });

/** 2 つのコミットで、フォルダの中身が同じか。新しいほう（after）にフォルダが無ければ、替える先が無いので同じとみなす */
export async function isSameFolder(reader: RepositoryReader, path: string, before: string, after: string): Promise<boolean> {
  const [old, now] = (await Promise.all([before, after].map((sha) => entriesAt(reader, sha)))).map((entries) => entries.filter((entry) => under(path, entry.path)));
  return now!.length === 0 || JSON.stringify(old) === JSON.stringify(now);
}

export async function headOf(reader: RepositoryReader): Promise<string> {
  const { default_branch: branch } = await reader.get("");
  const { commit } = await reader.get(`/branches/${encodeURIComponent(String(branch))}`);
  return String(recordOf(commit)["sha"]);
}
