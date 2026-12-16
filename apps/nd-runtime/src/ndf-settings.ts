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

/** 打つ `ndf` のサブコマンド。`version` は `ndf --version` */
export type SettingsCommand = "list" | "schema" | "version";
export type SettingsRunner = (command: SettingsCommand) => Promise<CommandResult>;
export type SettingsPlace = {
  readonly place: string;
  /** 変わったら、見ていなくても読み直す値（所有PC の設定のファイルの中身など） */
  readonly stamp: string;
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

const ARGS: Readonly<Record<SettingsCommand, readonly string[]>> = { list: ["settings", "list"], schema: ["settings", "schema"], version: ["--version"] };

/** セッションのコンテナ。リポジトリの作業場所で打つ（session-queues.ts と同じ） */
const IN_REPO = 'cd "/work/$ND_RELAY_CONTAINER_NAME" && exec ndf "$@"';
/** 開発コンテナ。NDF を Claude Code のプラグインとしてだけ入れていると PATH に無いので、プラグインの置き場の新しい版を使う */
const IN_DEV = 'ndf=$(command -v ndf || ls -d "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/plugins/cache/ai-plugins/ndf/*/bin/ndf 2> /dev/null | sort -V | tail -n 1); [ -n "$ndf" ] || exit 127; exec "$ndf" "$@"';

const inContainer =
  (script: string) =>
  (docker: CommandRunner, container: string, signal?: AbortSignal): SettingsRunner =>
  (command) =>
    docker(["exec", container, "sh", "-c", script, "sh", ...ARGS[command]], { timeoutMs: READ_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
export const sessionSettingsRunner = inContainer(IN_REPO);
export const devSettingsRunner = inContainer(IN_DEV);

/** 「PC だけ」の場所。ネットワークも作業場所も渡さない一時のコンテナの NDF に、`input`（PC の設定のファイルの中身）を読ませる */
export const pcSettingsRunner =
  (docker: CommandRunner, argsOf: (command: SettingsCommand) => readonly string[], input: string, signal?: AbortSignal): SettingsRunner =>
  (command) =>
    docker(argsOf(command), { input, timeoutMs: ONE_OFF_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });

/** PC にあるユーザーと所有PC の設定のファイルの中身を、session.sh の `settings` が受ける JSON にする。無いファイルは載せない */
export async function readPcSettings(env: NodeJS.ProcessEnv, home: string): Promise<string> {
  const config = env["XDG_CONFIG_HOME"];
  const dir = join(config !== undefined && isAbsolute(config) ? config : join(home, ".config"), "ndf", "settings");
  const files: Record<string, string> = {};
  for (const scope of ["user", "pc"]) {
    try {
      files[scope] = await readFile(join(dir, `${scope}.json`), "utf8");
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
  }
  return JSON.stringify(files);
}

const output = z.looseObject({
  items: z.array(z.unknown()),
  metrics: z.looseObject({ format: z.unknown().optional(), ndf_version: z.string().nullish().catch(null) }),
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

function definitionsOf(items: readonly unknown[]): NdfSettingDefinition[] {
  const read = parseAll(definitionItem, items).slice(0, NDF_SETTINGS_MAX);
  return fit((max) =>
    read.flatMap((d) => {
      const text = (value: string): string => cut(value, Math.min(max, NDF_SETTING_TEXT_MAX));
      return ndfSettingDefinition.safeParse({ key: d.key, description: text(d.description), description_en: d.description_en == null ? null : text(d.description_en), unit: d.unit || null, class: d.class, scopes: d.scopes.slice(0, NDF_SCOPES_MAX), pending: d.pending }).data ?? [];
    }),
  );
}

function valuesOf(items: readonly unknown[], classes: ReadonlyMap<string, string>): NdfSettingValue[] {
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
      return ndfSettingValue.safeParse({ key: item.key, ...sent(item), merged: (item.merged ?? []).slice(0, NDF_SCOPES_MAX), unused }).data ?? [];
    }),
  );
}

export type Definitions = { readonly version: string; readonly digest: string; readonly items: NdfSettingDefinition[] };
type Read = { readonly reading: Omit<NdfSettingReading, "place" | "read_at">; readonly definitions: Definitions | null };

/**
 * 見る場所 1 つの設定を読む。定義は、同じ版で読んだ `known` があれば読み直さない。
 * 今だけ読めないとき（時間切れ・コンテナが止まったところ・形の崩れた出力）は null で、前に届いた値を保つ
 */
export async function readNdfSettings(run: SettingsRunner, known: Definitions | null): Promise<Read | null> {
  const failed = (code: NdfSettingProblem["code"], version: string | null, text = ""): Read => ({
    reading: { ndf_version: version, definitions_digest: null, problem: { code, text: cut(shortPath(String(redact(text))), NDF_SETTING_TEXT_MAX) }, values: [], unknown: [] },
    definitions: null,
  });
  const listed = await run("list");
  if (listed.code === 126 || listed.code === 127) return failed("ndf_missing", null);
  const list = outputOf(listed);
  if (listed.code !== 0) {
    // 終了コード 2 は、settings を知らない前の NDF か、設定のファイルを読めないとき。定義を読めるかで見分ける
    if (listed.code !== 2) return null;
    const schema = await run("schema");
    if (schema.code === 0) return failed("unreadable", outputOf(schema)?.metrics.ndf_version ?? null, list?.cause?.detail);
    if (schema.code !== 2) return null;
    const version = await run("version");
    return failed("unsupported", version.code === 0 ? (/\d+\.\d+\.\S+/.exec(version.stdout)?.[0] ?? null) : null);
  }
  if (list === null) return null;
  const version = list.metrics.ndf_version ?? null;
  if (list.metrics.format !== FORMAT) return failed("format_unknown", version);
  let definitions = known !== null && known.version === version ? known : null;
  if (definitions === null) {
    const result = await run("schema");
    const schema = result.code === 0 ? outputOf(result) : null;
    if (schema === null) return null;
    if (schema.metrics.format !== FORMAT) return failed("format_unknown", version);
    const items = definitionsOf(schema.items);
    definitions = { version: version ?? "", digest: createHash("sha256").update(JSON.stringify(items)).digest("hex"), items };
  }
  const classes = new Map(definitions.items.map((d) => [d.key, d.class]));
  const unknown = parseAll(unknownItem, list.items).slice(0, NDF_SETTINGS_MAX).map(({ key, scope, path }) => ({ key, scope, path: pathOf(path) }));
  return { reading: { ndf_version: version, definitions_digest: definitions.digest, problem: null, values: valuesOf(list.items, classes), unknown }, definitions };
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
    if (last === undefined) return true;
    return (last.stamp !== stamp || place === viewed) && atMs - last.atMs >= REREAD_MS;
  };
  const read = async ({ place, stamp, run }: SettingsPlace, atMs: number): Promise<void> => {
    tried.set(place, { atMs, stamp: null });
    const result = await readNdfSettings(run, definitions.get(place) ?? null);
    if (result === null) return;
    if (result.definitions !== null) definitions.set(place, result.definitions);
    tried.set(place, { atMs, stamp });
    outbox.set(place, { reading: ndfSettingReading.parse({ place, ...result.reading, read_at: new Date(atMs).toISOString() }) });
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
