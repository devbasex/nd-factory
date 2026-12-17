import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { NdfSettingReportRequest, NdfSettingReportResponse } from "@nd-factory/contracts/machine-endpoint";
import {
  NDF_SCOPES_MAX,
  NDF_SETTING_TEXT_MAX,
  NDF_SETTING_VALUE_MAX,
  NDF_SETTINGS_MAX,
  type NdfSettingDefinition,
  ndfSettingDefinition,
  type NdfSettingProblem,
  type NdfSettingReading,
  ndfSettingRule,
  type NdfPcFileScope,
  ndfPcFileScope,
  type NdfWritableScope,
  ndfWritableScope,
  ndfSettingReading,
  type NdfSettingValue,
  ndfSettingValue,
} from "@nd-factory/contracts/rows/local";
import { redact } from "@nd-factory/core/redact";
import { z } from "zod";
import { cut } from "./approvals.ts";
import type { CommandResult, CommandRunner } from "./command.ts";
import { isErrno } from "./state.ts";

// NDF の設定（`ndf settings schema`・`list`）を見る場所ごとに読み、送る形にする（docs/nd-factory/detail/ndf-settings.md）。
// 効いている値・決めたスコープ・使わなかった理由は NDF の答えのまま送り、優先順位と重ね方をここに書かない。
// 実行の中身を決める区分の値は送らず、ほかの値も秘密の形を伏せてから送る

/** 打つ `ndf` のサブコマンド。`version` は `ndf --version`。`without-*` は、そのスコープのファイルが無いものとして打つ `list`（値を消した後に効く値） */
export type SettingsCommand = "list" | "schema" | "version";
type Removal = `without-${NdfWritableScope}`;
export type SettingsQuery = SettingsCommand | Removal;
export type SettingsRunner = (command: SettingsQuery) => Promise<CommandResult>;
export type SettingsPlace = {
  readonly place: string;
  /** 変わったら、見ていなくても読み直す値（所有PC の設定のファイルの中身など） */
  readonly stamp: string;
  /** PC の設定のうち、この場所へ渡せなかったもの */
  readonly undelivered?: NonNullable<NdfSettingReading["undelivered"]>;
  readonly run: SettingsRunner;
};

/** 読める出力の形の版（`metrics.format`） */
const FORMAT = 1;
const READ_TIMEOUT_MS = 30_000;
/** 一時のコンテナの起動を含めて待つ上限 */
const ONE_OFF_TIMEOUT_MS = 60_000;
/** 同じ場所を読み直す間隔の下限。画面を見ている間のハートビート（60 秒ごと）の応答のたびに、1 回読む */
const REREAD_MS = 55_000;
/** 値をサービスへ送ってよい区分。NDF が足した知らない区分は、実行の中身を決めるものと同じく送らない */
const SENT_CLASSES: ReadonlySet<string> = new Set(["normal", "guard"]);
/** 値と定義のそれぞれの、JSON にした大きさの上限（バイト）。DynamoDB の 1 行（400 KB）に収める */
const ROW_MAX_BYTES = 300_000;
/** 行に収まるまで、1 つの値と説明の文の上限をこの順に下げる */
const TEXT_LIMITS = [NDF_SETTING_VALUE_MAX, NDF_SETTING_TEXT_MAX, 200] as const;

/** 同時実行の上限は、nd ランタイムがコンテナごとに割り振るので（runner.md）、ここでは変えさせない */
const CONCURRENCY_KEY = "queue.concurrency";
/** 画面の 1 つの欄で確かめられない、JSON Schema の語。使う定義には形を付けず、変えられないキーにする */
const OPEN_WORDS = ["const", "multipleOf", "format", "anyOf", "oneOf", "allOf", "not", "if", "$ref"];

const ARGS: Readonly<Record<SettingsQuery, readonly string[]>> = {
  list: ["settings", "list"],
  schema: ["settings", "schema"],
  version: ["--version"],
  "without-user": ["without", "user", "settings", "list"],
  "without-pc": ["without", "pc", "settings", "list"],
  "without-container": ["without", "container", "settings", "list"],
  "without-repo": ["without", "repo", "settings", "list"],
};

/**
 * 引数が `without <スコープ> …` なら、設定の置き場を、そのスコープのファイルを除いた一時の写しにして打つ。元のファイルには触れない。
 * リポジトリを除くときは、この作業場所だけの値（.ndf/*.local.json）だけを写した、一時の git のリポジトリで打つ
 */
const RUN_NDF = '[ "$1" = without ] || exec "$ndf" "$@"; from="${XDG_CONFIG_HOME:-$HOME/.config}/ndf/settings"; tmp=$(mktemp -d) && mkdir -p "$tmp/ndf/settings" || exit 1; for f in "$from"/*.json; do [ ! -f "$f" ] || [ "${f##*/}" = "$2.json" ] || cp "$f" "$tmp/ndf/settings/"; done; if [ "$2" = repo ]; then mkdir -p "$tmp/repo/.ndf" && git init -q "$tmp/repo" || exit 1; for f in .ndf/*.local.json; do [ ! -f "$f" ] || cp "$f" "$tmp/repo/.ndf/"; done; cd "$tmp/repo" || exit 1; fi; shift 2; XDG_CONFIG_HOME="$tmp" "$ndf" "$@"; code=$?; rm -rf "$tmp"; exit "$code"';
/** セッションのコンテナ。リポジトリの作業場所で打つ（session-queues.ts と同じ） */
const IN_REPO = `cd "/work/$ND_RELAY_CONTAINER_NAME" || exit 1; ndf=$(command -v ndf) || exit 127; ${RUN_NDF}`;
/** 開発コンテナ。NDF を Claude Code のプラグインとしてだけ入れていると PATH に無いので、プラグインの置き場の新しい版を使う */
const IN_DEV = 'ndf=$(command -v ndf || ls -d "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/plugins/cache/ai-plugins/ndf/*/bin/ndf 2> /dev/null | sort -V | tail -n 1); [ -n "$ndf" ] || exit 127; ' + RUN_NDF;

const inContainer =
  (script: string) =>
  (docker: CommandRunner, container: string, signal?: AbortSignal): SettingsRunner =>
  (command) =>
    docker(["exec", container, "sh", "-c", script, "sh", ...ARGS[command]], { timeoutMs: READ_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
export const sessionSettingsRunner = inContainer(IN_REPO);
export const devSettingsRunner = inContainer(IN_DEV);

/** コンテナの NDF に、PC の設定の写しを受け取らせる。書いた人の名前には nd-factory を残す */
export type SettingsReceiver = (scope: NdfPcFileScope, text: string) => Promise<CommandResult>;
const BY = ["--by", "nd-factory"];
const receiverIn =
  (script: string) =>
  (docker: CommandRunner, container: string, signal?: AbortSignal): SettingsReceiver =>
  (scope, text) =>
    docker(["exec", "--interactive", container, "sh", "-c", script, "sh", "settings", "receive", "--scope", scope, ...BY], { input: text, timeoutMs: READ_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
export const sessionSettingsReceiver = receiverIn(IN_REPO);
export const devSettingsReceiver = receiverIn(IN_DEV);

/** コンテナの NDF の、コンテナのスコープだけを読み書きする */
export type ContainerSettings = {
  list(): Promise<CommandResult>;
  schema(): Promise<CommandResult>;
  /** `value` は `ndf settings set` の引数で、null は削除。`revision` は読んだファイルの中身のハッシュで、変わっていれば NDF が断る */
  write(key: string, value: string | null, revision: string | null): Promise<CommandResult>;
};
const ownSettingsIn =
  (script: string) =>
  (docker: CommandRunner, container: string, signal?: AbortSignal): ContainerSettings => {
    const run = (...args: readonly string[]): Promise<CommandResult> => docker(["exec", container, "sh", "-c", script, "sh", "settings", ...args], { timeoutMs: READ_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
    const scope = ["--scope", "container"];
    return {
      list: () => run("list", ...scope),
      schema: () => run("schema"),
      // `--` より後は、- で始まる値も引数の名前と読まれない
      write: (key, value, revision) => run(value === null ? "unset" : "set", ...scope, ...BY, ...(revision === null ? [] : ["--if-revision", revision]), "--", key, ...(value === null ? [] : [value])),
    };
  };
export const sessionOwnSettings = ownSettingsIn(IN_REPO);
export const devOwnSettings = ownSettingsIn(IN_DEV);

/** PC にある、ユーザーと所有PC の設定のファイルの中身。無いファイルは載せない */
export type PcSettings = Partial<Readonly<Record<NdfPcFileScope, string>>>;

/** 「PC だけ」の場所。ネットワークも作業場所も渡さない一時のコンテナの NDF に、PC の設定のファイルの中身を読ませる（session.sh の `settings`） */
export const pcSettingsRunner =
  (docker: CommandRunner, argsOf: (command: SettingsCommand) => readonly string[], files: PcSettings, signal?: AbortSignal): SettingsRunner =>
  (command) => {
    const without = ndfPcFileScope.options.find((scope) => command === `without-${scope}`);
    const input = JSON.stringify(Object.fromEntries(Object.entries(files).filter(([scope]) => scope !== without)));
    return docker(argsOf(command === "schema" || command === "version" ? command : "list"), { input, timeoutMs: ONE_OFF_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
  };

export function pcSettingsPath(env: NodeJS.ProcessEnv, home: string, scope: NdfPcFileScope): string {
  const config = env["XDG_CONFIG_HOME"];
  return join(config !== undefined && isAbsolute(config) ? config : join(home, ".config"), "ndf", "settings", `${scope}.json`);
}

export async function readPcSettings(env: NodeJS.ProcessEnv, home: string): Promise<PcSettings> {
  const files: Partial<Record<NdfPcFileScope, string>> = {};
  for (const scope of ndfPcFileScope.options) {
    try {
      files[scope] = await readFile(pcSettingsPath(env, home, scope), "utf8");
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
  }
  return files;
}

const output = z.looseObject({
  items: z.array(z.unknown()),
  // revisions はスコープごとの、読んだファイルと中身のハッシュ。revision は、読んだ後にファイルが変わったので断ったときの、今のハッシュ
  metrics: z.looseObject({ format: z.unknown().optional(), ndf_version: z.string().nullish().catch(null), revisions: z.record(z.string(), z.record(z.string(), z.string())).optional().catch(undefined), revision: z.string().optional().catch(undefined) }),
  cause: z.looseObject({ kind: z.string(), detail: z.string().catch("") }).nullish().catch(null),
});
const definitionItem = z.looseObject({
  kind: z.literal("setting-definition"),
  key: z.string(),
  description: z.string().catch(""),
  description_en: z.string().nullish().catch(null),
  unit: z.string().nullish().catch(null),
  class: z.string(),
  scopes: z.array(z.string()),
  pending: z.boolean().catch(false),
  settable: z.boolean().catch(false),
});
const scopeValue = { scope: z.string(), value: z.unknown(), path: z.string().nullish().catch(null) };
const valueItem = z.looseObject({
  kind: z.literal("setting"),
  key: z.string(),
  ...scopeValue,
  merged: z.array(z.string()).nullish().catch(null),
  unused: z.array(z.looseObject({ ...scopeValue, reason: z.string() })).nullish().catch(null),
});
const unknownItem = z.looseObject({ kind: z.literal("unknown-setting"), key: z.string(), scope: z.string(), path: z.string().nullish().catch(null) });

type Output = z.infer<typeof output>;
/** 結果の JSON（標準出力の最後の 1 行）。読めなければ null */
function outputOf(result: CommandResult): Output | null {
  try {
    return output.parse(JSON.parse(result.stdout.trim().split("\n").at(-1) ?? ""));
  } catch {
    return null;
  }
}

/** ファイルのパスを、利用者の名前や作業場所の名前を含まない形に縮める。環境変数の名前はそのまま */
export const shortPath = (text: string): string => text.replaceAll(/\/\S*?\/(\.ndf\/)/g, "$1").replaceAll(/\/\S*?\/(ndf\/settings\/)/g, "~/.config/$1");
const reasonText = (text: string): string => cut(shortPath(String(redact(text))), NDF_SETTING_TEXT_MAX);

/** NDF が書き込みを受けたか。`refused` は NDF が断った（試し直しても同じ）、null は今だけ打てなかった */
export function writeOutcomeOf(result: CommandResult): { readonly refused: string | null } | null {
  if (result.code === 0) return { refused: null };
  const cause = outputOf(result)?.cause;
  if (cause != null) return { refused: reasonText(cause.detail) };
  // settings を知らない前の NDF（2）か、ndf が無い
  return [2, 126, 127].includes(result.code) ? { refused: "" } : null;
}

/** 読んだ後にファイルが変わったので、NDF が書かずに断ったか */
export const isStaleWrite = (result: CommandResult): boolean => result.code !== 0 && outputOf(result)?.metrics.revision !== undefined;

const pathOf = (path: string | null | undefined): string | null => {
  if (path == null || path === "") return null;
  const short = shortPath(path);
  return cut(short.startsWith("/") ? (short.split("/").at(-1) ?? "-") : short, 300) || null;
};

/** 上限を下げながら、行に収まる大きさの一覧を作る */
function fit<T>(build: (max: number) => T[]): T[] {
  let items: T[] = [];
  for (const max of TEXT_LIMITS) {
    items = build(max);
    if (Buffer.byteLength(JSON.stringify(items)) <= ROW_MAX_BYTES) return items;
  }
  return items;
}

const parseAll = <T>(schema: z.ZodType<T>, items: readonly unknown[]): T[] => items.flatMap((item) => schema.safeParse(item).data ?? []);

/** 画面の 1 つの欄で表せる形。表せなければ付けない */
function ruleOf(definition: Readonly<Record<string, unknown>>): Pick<NdfSettingDefinition, "rule"> {
  if (OPEN_WORDS.some((word) => word in definition)) return {};
  const words = Object.keys(ndfSettingRule.shape).filter((word) => definition[word] !== undefined);
  const rule = ndfSettingRule.safeParse(Object.fromEntries(words.map((word) => [word, definition[word]]))).data;
  return rule === undefined ? {} : { rule };
}

function definitionsOf(items: readonly unknown[]): NdfSettingDefinition[] {
  const read = parseAll(definitionItem, items).slice(0, NDF_SETTINGS_MAX);
  return fit((max) =>
    read.flatMap((d) => {
      const text = (value: string): string => cut(value, Math.min(max, NDF_SETTING_TEXT_MAX));
      return ndfSettingDefinition.safeParse({ key: d.key, description: text(d.description), description_en: d.description_en == null ? null : text(d.description_en), unit: d.unit || null, class: d.class, scopes: d.scopes.slice(0, NDF_SCOPES_MAX), pending: d.pending, settable: d.settable, ...ruleOf(d), ...(d.key === CONCURRENCY_KEY ? { managed: "concurrency" } : {}) }).data ?? [];
    }),
  );
}

type Item = z.infer<typeof valueItem>;
/** その値が、スコープ `scope` に書いてあるか */
const isSetIn = (item: Item, scope: string): boolean => item.scope === scope || item.unused?.some((u) => u.scope === scope) === true || item.merged?.includes(scope) === true;

function valuesOf(items: readonly unknown[], classes: ReadonlyMap<string, string>, removals: ReadonlyMap<NdfWritableScope, ReadonlyMap<string, Item>>): NdfSettingValue[] {
  const read = parseAll(valueItem, items).slice(0, NDF_SETTINGS_MAX);
  return fit((max) =>
    read.flatMap((item) => {
      const open = SENT_CLASSES.has(classes.get(item.key) ?? "");
      const sent = (v: { scope: string; value?: unknown; path?: string | null | undefined }): object => {
        const place = { scope: v.scope, path: pathOf(v.path) };
        const value = v.value ?? null;
        if (!open && value !== null) return { ...place, value: null, omitted: "command" };
        const text = JSON.stringify(redact(value));
        return text.length > max ? { ...place, value: null, omitted: "too_large" } : { ...place, value: text };
      };
      const unused = (item.unused ?? []).slice(0, NDF_SCOPES_MAX).map((u) => ({ ...sent(u), reason: u.reason }));
      const after_removal = [...removals].flatMap(([removed, after]) => {
        const next = isSetIn(item, removed) ? after.get(item.key) : undefined;
        return next === undefined ? [] : [{ removed, ...sent(next) }];
      });
      return ndfSettingValue.safeParse({ key: item.key, ...sent(item), merged: (item.merged ?? []).slice(0, NDF_SCOPES_MAX), unused, ...(after_removal.length === 0 ? {} : { after_removal }) }).data ?? [];
    }),
  );
}

export type Definitions = { readonly version: string; readonly digest: string; readonly items: NdfSettingDefinition[] };
type Read = { readonly reading: Omit<NdfSettingReading, "place" | "read_at">; readonly definitions: Definitions | null };

const failedRead = (code: NdfSettingProblem["code"], version: string | null, text = ""): Read => ({
  reading: { ndf_version: version, definitions_digest: null, problem: { code, text: reasonText(text) }, values: [], unknown: [] },
  definitions: null,
});

// 一覧の失敗の理由。終了コード 2 は、settings を知らない前の NDF か、設定のファイルを読めないとき。定義を読めるかで見分ける
async function listFailure(run: SettingsRunner, listed: Awaited<ReturnType<SettingsRunner>>): Promise<Read | null> {
  if (listed.code === 126 || listed.code === 127) return failedRead("ndf_missing", null);
  const detail = outputOf(listed)?.cause?.detail;
  if (listed.code !== 2) return null;
  const schema = await run("schema");
  if (schema.code === 0) return failedRead("unreadable", outputOf(schema)?.metrics.ndf_version ?? null, detail);
  if (schema.code !== 2) return null;
  const version = await run("version");
  return failedRead("unsupported", version.code === 0 ? (/\d+\.\d+\.\S+/.exec(version.stdout)?.[0] ?? null) : null);
}

async function readDefinitions(run: SettingsRunner, version: string | null): Promise<Definitions | "format_unknown" | null> {
  const result = await run("schema");
  const schema = result.code === 0 ? outputOf(result) : null;
  if (schema === null) return null;
  if (schema.metrics.format !== FORMAT) return "format_unknown";
  const items = definitionsOf(schema.items);
  return { version: version ?? "", digest: createHash("sha256").update(JSON.stringify(items)).digest("hex"), items };
}

// 値を消した後に効く値も、重ね方を計算せずに NDF に答えさせる。キーごとに独立なので、スコープごとに 1 回でそろう
async function readRemovals(run: SettingsRunner, items: readonly Item[]): Promise<Map<NdfWritableScope, ReadonlyMap<string, Item>>> {
  const removals = new Map<NdfWritableScope, ReadonlyMap<string, Item>>();
  for (const scope of ndfWritableScope.options) {
    if (!items.some((item) => isSetIn(item, scope))) continue;
    const result = await run(`without-${scope}`);
    const after = result.code === 0 ? outputOf(result) : null;
    if (after?.metrics.format === FORMAT) removals.set(scope, new Map(parseAll(valueItem, after.items).map((item) => [item.key, item])));
  }
  return removals;
}

/**
 * 見る場所 1 つの設定を読む。定義は、同じ版で読んだ `known` があれば読み直さない。
 * 今だけ読めないとき（時間切れ・コンテナが止まったところ・形の崩れた出力）は null で、前に届いた値を保つ
 */
export async function readNdfSettings(run: SettingsRunner, known: Definitions | null): Promise<Read | null> {
  const listed = await run("list");
  if (listed.code !== 0) return listFailure(run, listed);
  const list = outputOf(listed);
  if (list === null) return null;
  const version = list.metrics.ndf_version ?? null;
  if (list.metrics.format !== FORMAT) return failedRead("format_unknown", version);
  const definitions = known !== null && known.version === version ? known : await readDefinitions(run, version);
  if (definitions === null) return null;
  if (definitions === "format_unknown") return failedRead(definitions, version);
  const classes = new Map(definitions.items.map((d) => [d.key, d.class]));
  const unknown = parseAll(unknownItem, list.items).slice(0, NDF_SETTINGS_MAX).map(({ key, scope, path }) => ({ key, scope, path: pathOf(path) }));
  const removals = await readRemovals(run, parseAll(valueItem, list.items));
  return { reading: { ndf_version: version, definitions_digest: definitions.digest, problem: null, values: valuesOf(list.items, classes, removals), unknown }, definitions };
}

/** コンテナのスコープに今書いてある値と、ファイルの中身のハッシュ（ファイルが無ければ null）。NDF が読めなければ `refused`、今だけ読めなければ null */
export async function readContainerValue(own: ContainerSettings, key: string): Promise<{ readonly refused: string } | { readonly value: unknown; readonly revision: string | null } | null> {
  const listed = await own.list();
  const outcome = writeOutcomeOf(listed);
  if (outcome === null) return null;
  if (outcome.refused !== null) return { refused: outcome.refused };
  const list = outputOf(listed);
  if (list?.metrics.format !== FORMAT) return null;
  return { value: parseAll(valueItem, list.items).find((item) => item.key === key)?.value, revision: Object.values(list.metrics.revisions?.["container"] ?? {})[0] ?? null };
}

/** コンテナの NDF の、キーの定義。今だけ読めなければ null */
export async function readContainerDefinitions(own: ContainerSettings): Promise<readonly NdfSettingDefinition[] | null> {
  const result = await own.schema();
  const schema = result.code === 0 ? outputOf(result) : null;
  return schema?.metrics.format === FORMAT ? definitionsOf(schema.items) : null;
}

export type NdfSettingsReader = {
  /**
   * 読むべき場所があれば、裏で 1 つずつ読み始める。読むのは、まだ読んでいない場所・`stamp` の変わった場所・画面で見ている場所（`viewed`）。
   * `atMs` は呼び出し側が読んだ今の時刻で、読んだ時刻として送る。`places` に無くなった場所（止めたコンテナ）は忘れ、次に現れたときに読み直す
   */
  poll(places: readonly SettingsPlace[], viewed: string | null, atMs: number): void;
  /** まだ送っていない読み取り。無ければ null */
  due(): NdfSettingReportRequest | null;
  /** 受け取られた（`response`）か、断られた（null）。定義を求められたら、同じ読み取りを本体と一緒に送り直す。サーバーがまだ場所を知らなければ、間を置いて読み直す */
  sent(request: NdfSettingReportRequest, response: Pick<NdfSettingReportResponse, "result" | "definitions_wanted"> | null): void;
};

export function createNdfSettingsReader(deps: { signal?: AbortSignal | undefined; onReading: () => void; onProblem: () => void }): NdfSettingsReader {
  const outbox = new Map<string, NdfSettingReportRequest>();
  const definitions = new Map<string, Definitions>();
  /** 最後に読もうとした時刻と、読めたときの stamp（読めなければ null） */
  const tried = new Map<string, { atMs: number; stamp: string | null }>();
  let reading = false;

  const isDue = ({ place, stamp }: SettingsPlace, viewed: string | null, atMs: number): boolean => {
    const last = tried.get(place);
    // 読めた後に PC の設定が変わったら、画面の人が待っていることがあるので、すぐ読む
    if (last === undefined || (last.stamp !== null && last.stamp !== stamp)) return true;
    return (last.stamp === null || place === viewed) && atMs - last.atMs >= REREAD_MS;
  };
  const read = async ({ place, stamp, undelivered = [], run }: SettingsPlace, atMs: number): Promise<void> => {
    tried.set(place, { atMs, stamp: null });
    const result = await readNdfSettings(run, definitions.get(place) ?? null);
    if (result === null) return;
    if (result.definitions !== null) definitions.set(place, result.definitions);
    tried.set(place, { atMs, stamp });
    outbox.set(place, { reading: ndfSettingReading.parse({ place, ...result.reading, ...(undelivered.length === 0 ? {} : { undelivered }), read_at: new Date(atMs).toISOString() }) });
    deps.onReading();
  };

  return {
    poll: (places, viewed, atMs) => {
      if (reading) return;
      for (const known of [tried, definitions]) for (const place of known.keys()) if (!places.some((p) => p.place === place)) known.delete(place);
      // 画面の人が待っている場所から読む
      const targets = places.filter((p) => isDue(p, viewed, atMs)).sort((a, b) => Number(b.place === viewed) - Number(a.place === viewed));
      if (targets.length === 0) return;
      reading = true;
      void (async () => {
        for (const target of targets) {
          if (deps.signal?.aborted === true) return;
          await read(target, atMs).catch(() => {
            if (deps.signal?.aborted !== true) deps.onProblem();
          });
        }
      })().finally(() => {
        reading = false;
      });
    },
    due: () => outbox.values().next().value ?? null,
    sent: (request, response) => {
      const { place, definitions_digest } = request.reading;
      // 送っている間に読み直した値は、残して次に送る
      if (outbox.get(place) !== request) return;
      outbox.delete(place);
      const last = tried.get(place);
      if (response?.result === "closed" && last !== undefined) tried.set(place, { ...last, stamp: null });
      const known = definitions.get(place);
      if (response?.definitions_wanted === true && request.definitions === undefined && known?.digest === definitions_digest) outbox.set(place, { ...request, definitions: known.items });
    },
  };
}
