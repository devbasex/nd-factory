import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createClock } from "@nd-factory/core/clock";
import { type DevContainer, DEV_CONTAINER_NAME_MAX, DEV_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { createCollectorContext, createDockerRunner } from "./collect.ts";
import type { CommandResult, CommandRunner } from "./command.ts";
import type { Io } from "./io.ts";
import { readState, readTextOrNull, writeFileAtomic } from "./state.ts";

// 利用者の開発コンテナの一覧（docs/nd-factory/detail/dev-containers.md）。
// Docker は、だれがコンテナを作ったかを記録しない。自分のものと確かめられないコンテナは、名前も数も送らず、中でコマンドも動かさない。
// 会話を表示するための設置と読み出しは dev-container-relay.ts が行う。ここではコンテナの中に何も置かない。打つのは、Claude Code と Node.js の有無を見る `docker exec` だけである

/** nd ランタイムが作ったコンテナのラベル（session-containers.ts が付ける） */
const MANAGED_LABEL = "dev.nd-factory.machine";
/** 持ち主がコンテナの定義に付ける、ボタンを待たずに会話を表示する印 */
const SHOW_LABEL = "dev.nd-factory.dev-container";
const COMPOSE_PROJECT = "com.docker.compose.project";
const DEVCONTAINER_FOLDER = "devcontainer.local_folder";
/** コンテナを起こしたフォルダのラベル */
const FOLDER_LABELS = ["com.docker.compose.project.working_dir", DEVCONTAINER_FOLDER] as const;
const NODE_MIN_MAJOR = 24;
const TIMEOUT_MS = 10_000;
export const DEV_CONTAINERS_POLL_MS = 60_000;
/** 持ち主が `dev-containers` で書くファイル（`state.json` を書くのは `run` だけなので分ける） */
const CHOICES_FILE = "dev-containers.json";

/** `docker exec` が、コマンドを起動できなかったときの終了コード。`sh` の無いコンテナに当たる */
const NOT_STARTED: readonly number[] = [126, 127];

const INSPECT =
  '{"id":{{json .Id}},"name":{{json .Name}},"running":{{json .State.Running}},"paused":{{json .State.Paused}},"started_at":{{json .State.StartedAt}},"read_only":{{json .HostConfig.ReadonlyRootfs}},"labels":{{json .Config.Labels}}}';

/** PATH と、どの利用者のホームにもある置き場から、`claude` と `node` を探す。何も書かない。最後の `end` が、終わりまで動いた印 */
const PROBE = `while IFS=: read -r _ _ _ _ _ h _; do
  PATH="$PATH:$h/.local/bin:$h/.claude/local"
  for b in "$h"/.nvm/versions/node/*/bin; do PATH="$PATH:$b"; done
done < /etc/passwd
command -v claude > /dev/null 2>&1 && echo claude
set -f
IFS=:
for d in $PATH; do [ -x "$d/node" ] && echo "$("$d/node" --version 2> /dev/null) $d/node"; done
echo end`;

const inspected = z.object({
  id: z.string().regex(/^[0-9a-f]{64}$/),
  name: z.string().transform((name) => name.replace(/^\//, "")),
  running: z.boolean(),
  paused: z.boolean(),
  started_at: z.string(),
  read_only: z.boolean(),
  labels: z.record(z.string(), z.string()).nullable().transform((labels) => labels ?? {}),
});
type Inspected = z.infer<typeof inspected>;

/** `nodes` は、Node.js 24 以降の絶対パス（見つけた順） */
type Probe = { readonly claude: boolean; readonly nodes: readonly string[] };
/** 中を見た結果。コンテナを起動し直すまで、1 回だけ見る */
export type ProbeCache = Map<string, Probe>;

/** 一覧から外した理由。`nd-runtime dev-containers` だけが出し、サービスへは送らない */
type ExcludedReason = "managed" | "not_mine" | "not_seen_running" | "no_claude" | "unreadable";
export type DevContainerScan = {
  readonly listed: readonly DevContainer[];
  /** 上限で切って `listed` に入れなかった残りの数。切っていなければ 0 */
  readonly remaining: number;
  /** 一覧に出したコンテナの ID ごとの、設置に使う値。サービスへは送らない */
  readonly facts: ReadonlyMap<string, DevContainerFacts>;
  readonly excluded: readonly { readonly id: string; readonly name: string; readonly reason: ExcludedReason }[];
};

/** `unit` は、作り直しても同じコンテナとみなす単位（`unitOf`）。`auto` は、ボタンを待たずに会話を表示する印があるか。`started_at` は起動の時刻で、止まっていれば null */
type DevContainerFacts = { readonly unit: string; readonly auto: boolean; readonly started_at: string | null; readonly nodes: readonly string[] };

export type DevContainerDeps = {
  docker: CommandRunner;
  /** nd ランタイムを動かす OS ユーザー */
  uid: number;
  collectorName: string;
  /** ファイルかディレクトリの実体の持ち主。無ければ null（テストは差し替える） */
  ownerOf?: ((path: string) => Promise<number | null>) | undefined;
  signal?: AbortSignal | undefined;
};

export type DevContainerHints = {
  /** 持ち主が `add` で選んだコンテナの ID */
  readonly added: ReadonlySet<string>;
  /** 一度でも一覧に出たコンテナの ID */
  readonly known: ReadonlySet<string>;
  /** 設置の手順を済ませ、会話を集めているコンテナの ID */
  readonly collected: ReadonlySet<string>;
};

const statOwner = async (path: string): Promise<number | null> => {
  try {
    return (await stat(path)).uid;
  } catch {
    return null;
  }
};

/** Docker のソケットの実体の持ち主が自分か。ソケットでない接続先（tcp・ssh）と、確かめられないときは偽 */
async function ownsDocker(deps: DevContainerDeps, run: Run): Promise<boolean> {
  const result = await run(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
  const path = result?.code === 0 ? /^unix:\/\/(\/.+)$/.exec(result.stdout.trim())?.[1] : undefined;
  return path !== undefined && (await (deps.ownerOf ?? statOwner)(path)) === deps.uid;
}

/** 自分のコンテナか。`docker inspect` の値と PC のファイルだけで決め、コンテナの中では何も動かさない */
async function isMine(container: Inspected, ownDocker: boolean, added: ReadonlySet<string>, deps: DevContainerDeps): Promise<boolean> {
  if (ownDocker || added.has(container.id)) return true;
  const folders = FOLDER_LABELS.flatMap((label) => container.labels[label] ?? []).filter((path) => isAbsolute(path));
  const owners = (await Promise.all(folders.map(deps.ownerOf ?? statOwner))).filter((owner) => owner !== null);
  // ラベルのフォルダの持ち主が食い違うときは、自分のものとしない
  return owners.length > 0 && owners.every((owner) => owner === deps.uid);
}

/** 動いているコンテナの中に、Claude Code と Node.js 24 以降があるか。確かめられなければ null。自分のものと確かめた後にだけ呼ぶ */
async function probe(id: string, run: Run): Promise<Probe | null> {
  const result = await run(["exec", "--user", "0", id, "sh", "-c", PROBE]);
  if (result === null) return null;
  if (NOT_STARTED.includes(result.code)) return { claude: false, nodes: [] };
  const lines = result.stdout.trimEnd().split("\n");
  if (result.code !== 0 || lines.at(-1) !== "end") return null;
  const nodes = lines.flatMap((line) => {
    const [, major, path] = /^v(\d+)\.\S* (\/.+)$/.exec(line) ?? [];
    return path !== undefined && Number(major) >= NODE_MIN_MAJOR ? [path] : [];
  });
  return { claude: lines.includes("claude"), nodes: [...new Set(nodes)] };
}

function sourceOf(labels: Readonly<Record<string, string>>): DevContainer["source"] {
  // フォルダのパスは送らず、最後の名前だけにする
  const folder = labels[DEVCONTAINER_FOLDER]?.split(/[/\\]/).findLast((part) => part !== "");
  if (folder !== undefined) return { kind: "devcontainer", name: folder.slice(0, DEV_CONTAINER_NAME_MAX) };
  const project = labels[COMPOSE_PROJECT] ?? "";
  return project === "" ? null : { kind: "compose", name: project.slice(0, DEV_CONTAINER_NAME_MAX) };
}

/** 作り直しても同じコンテナとみなす単位。compose のサービスか devcontainer のフォルダで、どちらのラベルも無いものと `compose run` のものは、そのコンテナだけ */
function unitOf({ id, labels }: Inspected): string {
  const [project, service] = [labels[COMPOSE_PROJECT], labels["com.docker.compose.service"]];
  if (labels["com.docker.compose.oneoff"] === "True") return JSON.stringify(["id", id]);
  if (project !== undefined && service !== undefined) return JSON.stringify(["compose", project, service, labels["com.docker.compose.container-number"] ?? "1"]);
  const folder = labels[DEVCONTAINER_FOLDER];
  return JSON.stringify(folder === undefined ? ["id", id] : ["devcontainer", folder, labels["devcontainer.config_file"] ?? ""]);
}

function stateOf(container: Inspected, found: Probe, collected: ReadonlySet<string>): DevContainer["state"] {
  if (collected.has(container.id)) return "shown";
  if (container.read_only) return "read_only";
  return found.nodes.length > 0 ? "not_installed" : "node_missing";
}

type Run = (args: readonly string[]) => Promise<CommandResult | null>;
/** `docker` を打つ。打てなければ null。止める合図のほかでは投げない */
const quietRunner =
  (deps: DevContainerDeps): Run =>
  async (args) => {
    try {
      return await deps.docker(args, { timeoutMs: TIMEOUT_MS, ...(deps.signal === undefined ? {} : { signal: deps.signal }) });
    } catch {
      deps.signal?.throwIfAborted();
      return null;
    }
  };

type Owned = { readonly container: Inspected; readonly verdict: "mine" | "managed" | "not_mine" };

/** コンテナごとに、自分のものかを決める。もう無い ID は返さない。`docker` を使えなければ null。コンテナの中では何も動かさない */
async function judgeOwners(deps: DevContainerDeps, run: Run, added: ReadonlySet<string>, ids: readonly string[]): Promise<readonly Owned[] | null> {
  // 無いコンテナがあると終了コードは 1 になるが、残りの行は出る
  const shown = await run(["container", "inspect", "--format", INSPECT, ...ids]);
  if (shown === null || (shown.code !== 0 && shown.stdout.trim() === "" && !/no such container/i.test(shown.stderr))) return null;
  const containers = shown.stdout.split("\n").flatMap((line) => (line.trim() === "" ? [] : [inspected.parse(JSON.parse(line))]));
  if (containers.length === 0) return [];
  const ownDocker = await ownsDocker(deps, run);
  return await Promise.all(
    containers.map(async (container): Promise<Owned> => {
      if (container.labels[MANAGED_LABEL] !== undefined || container.name === deps.collectorName) return { container, verdict: "managed" };
      return { container, verdict: (await isMine(container, ownDocker, added, deps)) ? "mine" : "not_mine" };
    }),
  );
}

/** 渡した ID のうち、今も自分のものと確かめられるコンテナが動いているか。設置と読み出しの直前に通す。`docker` を使えなければ null */
export async function confirmMine(deps: DevContainerDeps, added: ReadonlySet<string>, ids: readonly string[]): Promise<ReadonlyMap<string, { readonly running: boolean }> | null> {
  if (ids.length === 0) return new Map();
  const owned = await judgeOwners(deps, quietRunner(deps), added, ids);
  return owned && new Map(owned.flatMap(({ container, verdict }) => (verdict === "mine" ? [[container.id, { running: container.running && !container.paused }] as const] : [])));
}

/** PC のコンテナを、一覧に出すものと、外すもの（理由つき）に分ける。`docker` を使えなければ null。止める合図のほかでは投げない */
export async function scanDevContainers(deps: DevContainerDeps, hints: DevContainerHints, cache: ProbeCache): Promise<DevContainerScan | null> {
  const run = quietRunner(deps);
  const ps = await run(["ps", "--all", "--no-trunc", "--quiet"]);
  if (ps === null || ps.code !== 0) return null;
  const ids = ps.stdout.split("\n").flatMap((line) => (line.trim() === "" ? [] : [line.trim()]));
  if (ids.length === 0) return { listed: [], remaining: 0, facts: new Map(), excluded: [] };
  const owned = await judgeOwners(deps, run, hints.added, ids);
  if (owned === null || owned.length === 0) return null;
  const facts = new Map<string, DevContainerFacts>();
  const judge = async ({ container, verdict }: Owned): Promise<DevContainer | ExcludedReason> => {
    if (verdict !== "mine") return verdict;
    const base = { unit: unitOf(container), auto: container.labels[SHOW_LABEL] === "show" };
    const item = { docker_container_id: container.id, name: container.name.slice(0, DEV_CONTAINER_NAME_MAX), source: sourceOf(container.labels) };
    if (!container.running || container.paused) {
      if (!hints.known.has(container.id)) return "not_seen_running";
      facts.set(container.id, { ...base, started_at: null, nodes: [] });
      return { ...item, state: "stopped" };
    }
    const key = `${container.id} ${container.started_at}`;
    const found = cache.get(key) ?? (await probe(container.id, run));
    if (found === null) return "unreadable";
    cache.set(key, found);
    if (!found.claude) return "no_claude";
    facts.set(container.id, { ...base, started_at: container.started_at, nodes: found.nodes });
    return { ...item, state: stateOf(container, found, hints.collected) };
  };
  const judged = await Promise.all(owned.map(async (one) => ({ container: one.container, verdict: await judge(one) })));
  judged.sort((a, b) => a.container.name.localeCompare(b.container.name));
  const showable = judged.flatMap(({ verdict }) => (typeof verdict === "string" ? [] : [verdict]));
  const listed = showable.slice(0, DEV_CONTAINERS_MAX);
  return {
    listed,
    remaining: showable.length - listed.length,
    facts,
    excluded: judged.flatMap(({ container, verdict }) => (typeof verdict === "string" ? [{ id: container.id, name: container.name, reason: verdict }] : [])),
  };
}

// ---- 持ち主が PC で選ぶこと（`nd-runtime dev-containers`） ----

export const choicesSchema = z.object({
  /** `add` で選んだコンテナの ID。名前でなく ID で覚え、同じ名前で作られたほかの人のコンテナを含めない */
  added: z.array(z.string()),
  /** 最後に `dev-containers` を打った時刻（ミリ秒）。`run` は、これが進んだら中を見直す */
  rechecked_at: z.number(),
  /** 開発コンテナの会話への、フロントからの送信と回答を許しているか。`input on` を打つまでは許さない */
  input: z.boolean().default(false),
});
export type DevContainerChoices = z.infer<typeof choicesSchema>;

/** 選んだことを読む。無いか壊れていれば、何も選んでいないものとする（出さず、送信も受けない側に倒す） */
export async function readDevContainerChoices(dir: string): Promise<DevContainerChoices> {
  const none = { added: [], rechecked_at: 0, input: false };
  try {
    const text = await readTextOrNull(join(dir, CHOICES_FILE));
    return text === null ? none : choicesSchema.parse(JSON.parse(text));
  } catch {
    return none;
  }
}

const writeDevContainerChoices = (dir: string, choices: DevContainerChoices): Promise<void> => writeFileAtomic(join(dir, CHOICES_FILE), `${JSON.stringify(choices)}\n`, 0o600);

const NOT_REGISTERED = "まだ登録していません。init と register を実行してください";

/** `dev-containers input <on|off>`: 開発コンテナの会話への、フロントからの送信と回答を許す・止める。`run` が次の回に読み、サービスへ知らせる */
export async function devContainersInputCommand(dir: string, input: boolean, io: Io): Promise<number> {
  if ((await readState(dir)) === null) {
    io.err(NOT_REGISTERED);
    return 1;
  }
  await writeDevContainerChoices(dir, { ...(await readDevContainerChoices(dir)), input });
  io.out(
    input
      ? "自分で作成したコンテナの会話への、フロントからの送信と回答を許可しました。止めるには dev-containers input off を実行してください"
      : "自分で作成したコンテナの会話への、フロントからの送信と回答を止めました。会話の表示は続けます",
  );
  return 0;
}

const STATE_LABELS: Record<DevContainer["state"], string> = {
  not_installed: "起動中・会話は表示していません",
  shown: "起動中・会話を表示しています",
  install_failed: "起動中・会話を表示するための準備に失敗しました。1 分ごとにやり直します",
  node_missing: "起動中・コンテナに Node.js 24 以降をインストールすると表示できます",
  read_only: "起動中・読み取り専用のコンテナなので表示できません。書き込めるように再作成してください",
  stopped: "停止中・起動すると表示できます",
};
const REASON_LABELS: Record<ExcludedReason, string> = {
  managed: "nd ランタイムが作成したコンテナです",
  not_mine: "自分のコンテナと確認できません。自分のコンテナなら、dev-containers add <名前> を実行してください",
  not_seen_running: "停止中です。起動すると確認します",
  no_claude: "Claude Code がありません",
  unreadable: "コンテナの中を確認できませんでした。もう一度実行してください",
};

/** `dev-containers [add <名前>]`: 開発コンテナを見直し、一覧に出すものと、外したものを理由と一緒に出す。`add` は、名前か ID のコンテナを自分のものとして選ぶ */
export async function devContainersCommand(dir: string, add: string | null, io: Io, over: Partial<Pick<DevContainerDeps, "docker" | "ownerOf">> & { nowMs?: () => number } = {}): Promise<number> {
  const state = await readState(dir);
  if (state === null) {
    io.err(NOT_REGISTERED);
    return 1;
  }
  const seen = state.dev_containers ?? [];
  const docker = over.docker ?? createDockerRunner();
  const deps: DevContainerDeps = { docker, uid: io.uid, collectorName: createCollectorContext(docker, io.env, "").name, ownerOf: over.ownerOf };
  let { added } = await readDevContainerChoices(dir);
  const cache: ProbeCache = new Map();
  const scan = () =>
    scanDevContainers(deps, { added: new Set(added), known: new Set(seen.map((c) => c.docker_container_id)), collected: new Set(seen.flatMap((c) => (c.shown ? [c.docker_container_id] : []))) }, cache);
  let found = await scan();
  if (found === null) {
    io.err("docker を使えません。Docker が動いているかを確認してください");
    return 1;
  }
  if (add !== null) {
    const all = [...found.listed.map((c) => ({ id: c.docker_container_id, name: c.name, reason: null })), ...found.excluded];
    const target = all.find((c) => c.name === add || c.id === add);
    if (target === undefined) {
      io.err(`コンテナがありません: ${add}`);
      return 1;
    }
    if (target.reason === "managed") {
      io.err(`nd ランタイムが作成したコンテナは追加できません: ${add}`);
      return 1;
    }
    // もう無いコンテナの ID は残さない
    added = [...new Set([...added.filter((id) => all.some((c) => c.id === id)), target.id])];
    found = (await scan()) ?? found;
    io.out(`自分のコンテナとして追加しました: ${target.name}`);
  }
  // 調べている間に input を打たれていることがあるので、書く直前に読む
  const { input } = await readDevContainerChoices(dir);
  await writeDevContainerChoices(dir, { added, rechecked_at: (over.nowMs ?? createClock().epochMs)(), input });
  io.out("フロントに出すコンテナ（設定の「所有PC」の「ndfコンテナ」か「その他のコンテナ」）:");
  if (found.listed.length === 0) io.out("  （なし）");
  for (const { name, state } of found.listed) io.out(`  ${name}: ${STATE_LABELS[state]}`);
  if (found.remaining > 0) io.out(`  ほかに ${found.remaining} 件あります。PC のコンテナの全部は、docker ps --all で確認できます`);
  io.out("フロントに出さないコンテナ（この一覧は PC の中だけに出し、サービスへは送りません）:");
  if (found.excluded.length === 0) io.out("  （なし）");
  for (const { name, reason } of found.excluded) io.out(`  ${name}: ${REASON_LABELS[reason]}`);
  io.out(`フロントからの送信と回答: ${input ? "許可しています（止めるには dev-containers input off）" : "許可していません（許可するには dev-containers input on）"}`);
  return 0;
}
