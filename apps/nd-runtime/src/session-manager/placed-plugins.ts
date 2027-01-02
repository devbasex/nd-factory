import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { SessionPlugin } from "@nd-factory/contracts/machine-endpoint";
import { type PluginUnplacedReason, PLUGINS_MAX, RESERVED_PLUGIN_NAMES } from "@nd-factory/contracts/plugins";
import { type AuditPlacedPlugins, PLACED_SESSIONS_MAX } from "@nd-factory/contracts/rows/audit";
import { SESSION_CONTAINERS_MAX, type UnplacedPlugins, type UnplacedPluginsRemaining } from "@nd-factory/contracts/rows/local";
import { pluginsKept } from "@nd-factory/contracts/runtime-channel/session-containers";
import { exitCodeOf, type ProblemFacts, type SessionManager } from "../session-containers.ts";
import { orMissing, writeFileAtomic } from "../state.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";

// 本人が入れたプラグインと Skill（docs/nd-factory/plugins.md の「1 つを置くまで」）。中身は、コンテナの中の本人の GitHub のログインで取得し、
// PC の置き場に残して、ほかのセッションでも使う。コンテナの中で root が、選んだ SHA の中身かを確かめてから置く

/** 取得したもの（Git の pack）を残す、状態ディレクトリの中の置き場 */
const PLUGINS_DIR = "plugins";
/** 取得か配置に失敗したものを試し直すまでの長さ */
const RETRY_MS = 10 * 60_000;
/** セッションを始めるときに、配置を待つ長さ。過ぎたら会話を始め、残りは裏で置く */
const START_WAIT_MS = 60_000;
/** どのセッションも使わなくなった写しを残す長さと、見回る間隔 */
const UNUSED_MS = 30 * 24 * 60 * 60_000;
const SWEEP_MS = 24 * 60 * 60_000;
/** 中身が決まりに合わず、取り直しても置けない（session.sh の plugin-place の終了コード） */
const REFUSED = 3;
/** コンテナの中の手順が、まだ plugins-keep を知らない前の版（session.sh の「知らない手順」）。手順は、同じ回に hooks.ts が裏で入れ替える */
const UNKNOWN_STEP = 2;

/** 置いたものの印。違えば、選んだものと違う中身である */
export const pluginMark = ({ repository, path, commit_sha, manifest }: SessionPlugin): string => JSON.stringify([repository, path, commit_sha, ...(manifest === undefined ? [] : [manifest])]);
const copyOf = (plugin: SessionPlugin): string => `${createHash("sha256").update(pluginMark(plugin)).digest("hex")}.pack`;

type Placed = AuditPlacedPlugins[number]["plugins"];
/** 置く一覧。all は今あるものを残し、none は置き場ごと消す */
type Wanted = readonly SessionPlugin[] | "all" | "none";
/** 配置の途中でセッションが一時停止した。失敗として数えず、戻した後に一覧を受けたときに置き直す */
class SessionPaused extends Error {}
/** セッションごとの、置こうとしている一覧（JSON）と、置けなかったものを試し直す時刻 */
type Aim = { readonly key: string; retryAt: number | null };

type Problem = (reason: string, facts?: ProblemFacts) => void;

/** 取得した pack の、PC の置き場の写し */
function createPackCopies({ dir: stateDir, now }: ManagerDeps, runStep: SessionHost["runStep"]) {
  const dir = join(stateDir, PLUGINS_DIR);
  const fetching = new Map<string, Promise<string>>();
  let sweptAt = -Infinity;

  /** 取得した pack（base64）。PC の置き場に無ければ、セッションのコンテナの中で取得して残す。取得できなければ投げる */
  const fetchPack = async (sessionId: string, plugin: SessionPlugin): Promise<string> => {
    const copy = join(dir, copyOf(plugin));
    const kept = await orMissing(readFile(copy), null);
    if (kept !== null) return kept.toString("base64");
    const fetched = await runStep(sessionId, { kind: "plugin_fetch", plugin });
    if (fetched.code !== 0 || fetched.stdout === "") throw Object.assign(new Error("プラグインを取得できない"), { code: fetched.code });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(copy, Buffer.from(fetched.stdout, "base64"), 0o600);
    return fetched.stdout;
  };
  /** 同じものを並べて取得しない */
  const packOf = async (sessionId: string, plugin: SessionPlugin): Promise<string> => {
    const key = copyOf(plugin);
    const going = fetching.get(key) ?? fetchPack(sessionId, plugin).finally(() => fetching.delete(key));
    fetching.set(key, going);
    return await going;
  };
  const discard = async (plugin: SessionPlugin): Promise<void> => await rm(join(dir, copyOf(plugin)), { force: true });

  /** 使っている写しの時刻を今にし、長く使っていない写しを消す */
  const sweep = async (plugins: readonly SessionPlugin[]): Promise<void> => {
    if (now() - sweptAt < SWEEP_MS) return;
    sweptAt = now();
    const used = new Set(plugins.map(copyOf));
    for (const file of await orMissing(readdir(dir), [])) {
      const path = join(dir, file);
      if (used.has(file)) await utimes(path, now() / 1000, now() / 1000);
      else if (now() - (await stat(path)).mtimeMs > UNUSED_MS) await rm(path, { force: true });
    }
  };

  return { packOf, discard, sweep };
}

/** セッションごとに、置いてあるものを一覧にそろえる */
function createPlacer({ signal, now }: ManagerDeps, { operate, isPaused }: SessionHost, copies: ReturnType<typeof createPackCopies>, problem: Problem) {
  const aims = new Map<string, Aim>();
  /** 同じセッションの配置は、1 つずつ順に行う */
  const tails = new Map<string, Promise<void>>();
  const placed = new Map<string, Placed>();
  /** セッションごとの、最後にそろえたときに置けなかったものの理由。鍵は写しの名前 */
  const unplaced = new Map<string, ReadonlyMap<string, PluginUnplacedReason>>();
  /** 決まりに合わなかった中身。SHA が同じなら変わらないので、もう取得しない */
  const refused = new Set<string>();

  /** 1 つを取得して置く。置けたら null、置けなければその理由 */
  const placeOne = async (sessionId: string, plugin: SessionPlugin): Promise<PluginUnplacedReason | null> => {
    if (refused.has(copyOf(plugin))) return "refused";
    let pack: string;
    try {
      pack = await copies.packOf(sessionId, plugin);
    } catch (error) {
      if (await isPaused(sessionId)) throw new SessionPaused();
      problem("session_plugin_not_fetched", { session_id: sessionId, ...exitCodeOf(error) });
      return "not_fetched";
    }
    const result = await operate({ name: "session_plugin_place", session_id: sessionId, plugin, pack });
    const { code } = result;
    if (code === 0) return null;
    if (code === REFUSED) refused.add(copyOf(plugin));
    else if (await isPaused(sessionId)) throw new SessionPaused();
    // 壊れた写しなら、次に取り直す
    await copies.discard(plugin);
    const reason = code === REFUSED ? "refused" : "not_placed";
    problem(`session_plugin_${reason}`, { session_id: sessionId, ...exitCodeOf(result) });
    return reason;
  };

  /** まだ置いていないものを順に置く。待つ間に新しい一覧に替わったら、残りは次の回に任せる */
  const placeMissing = async (sessionId: string, aim: Aim, missing: readonly SessionPlugin[]) => {
    const done: SessionPlugin[] = [];
    const failures = new Map<string, PluginUnplacedReason>();
    for (const plugin of missing) {
      if (aims.get(sessionId) !== aim || signal?.aborted === true) break;
      const reason = await placeOne(sessionId, plugin);
      if (reason === null) done.push(plugin);
      else failures.set(copyOf(plugin), reason);
      if (reason !== null && reason !== "refused") aim.retryAt = now() + RETRY_MS;
    }
    return { done, failures };
  };

  /** 置いてあるものを `aim` にそろえる */
  const settle = async (sessionId: string, aim: Aim, plugins: Wanted): Promise<void> => {
    if (aims.get(sessionId) !== aim) return;
    const { stdout, code } = await operate({ name: "session_plugins_keep", session_id: sessionId, plugins: typeof plugins === "string" ? plugins : [...plugins] });
    if (code === UNKNOWN_STEP) {
      if (aims.get(sessionId) === aim) aims.delete(sessionId);
      return;
    }
    if (code !== 0) throw Object.assign(new Error("プラグインの置き場を用意できない"), { code });
    // 残したものの SHA は、次に一覧を受けたときに確かめて報告する
    if (plugins === "all") return;
    const kept = pluginsKept.parse(JSON.parse(stdout));
    const wanted = plugins === "none" ? [] : plugins;
    const isKept = ({ name }: SessionPlugin): boolean => kept.placed.includes(name);
    const { done, failures } = await placeMissing(sessionId, aim, wanted.filter((plugin) => !isKept(plugin)));
    const all = [...wanted.filter(isKept), ...done];
    unplaced.set(sessionId, failures);
    if (all.length > 0 || kept.removed || placed.has(sessionId)) placed.set(sessionId, all.map(({ name, commit_sha }) => ({ name, commit_sha })));
  };

  /** 一覧が前と違うか、試し直す時刻が来ていれば、裏でそろえる */
  const follow = (sessionId: string, plugins: Wanted): Promise<void> => {
    const key = JSON.stringify(plugins);
    const before = aims.get(sessionId);
    const tail = tails.get(sessionId) ?? Promise.resolve();
    if (before?.key === key && (before.retryAt === null || before.retryAt > now())) return tail;
    const aim: Aim = { key, retryAt: null };
    aims.set(sessionId, aim);
    const next = tail.then(() => settle(sessionId, aim, plugins)).catch(async (error: unknown) => {
      // 置き場を用意できなかった。次に一覧を受けたときに試し直す
      if (aims.get(sessionId) === aim) aims.delete(sessionId);
      if (error instanceof SessionPaused || (await isPaused(sessionId))) return;
      const wanted = typeof plugins === "string" ? [] : plugins;
      const isPlaced = (plugin: SessionPlugin): boolean => placed.get(sessionId)?.some(({ name, commit_sha }) => name === plugin.name && commit_sha === plugin.commit_sha) === true;
      unplaced.set(sessionId, new Map(wanted.filter((plugin) => !isPlaced(plugin)).map((plugin) => [copyOf(plugin), "not_placed"])));
      problem("session_plugins_not_placed", { session_id: sessionId, ...exitCodeOf(error) });
    });
    tails.set(sessionId, next);
    return next;
  };

  /** 次に一覧を受けたら、同じ一覧でもそろえ直す */
  const forget = (sessionId: string): void => void aims.delete(sessionId);

  return { follow, forget, placed, unplaced };
}

export function createPlacedPlugins(deps: ManagerDeps, host: SessionHost) {
  /** 最後に受け取った、セッションごとの一覧。まだ受け取っていなければ null */
  let received: ReadonlyMap<string, readonly SessionPlugin[]> | null = null;
  /** サーバーが上限で切って渡さなかったプラグインの、セッションごとの数 */
  let undelivered: ReadonlyMap<string, number> = new Map();
  /** サーバーが受けた報告（JSON） */
  const reported = new Map<string, string>();

  const problem: Problem = (reason, facts) => {
    if (deps.signal?.aborted !== true) deps.onProblem(reason, facts);
  };
  const copies = createPackCopies(deps, host.runStep);
  const { follow, forget, placed, unplaced } = createPlacer(deps, host, copies, problem);
  const isUsed = (): boolean => deps.usesPlugins?.() === true;
  /** 置く一覧。渡さない名前は、一覧にあっても置かない（plugins.md の「名前の重なり」） */
  const wantedOf = (sessionId: string): readonly SessionPlugin[] => (received?.get(sessionId) ?? []).filter(({ name }) => !RESERVED_PLUGIN_NAMES.includes(name));

  const placeSessionPlugins: SessionManager["placeSessionPlugins"] = async (lists, sessions) => {
    const going: Promise<void>[] = [];
    if (!isUsed()) {
      received = null;
      undelivered = new Map();
    } else if (lists !== undefined) {
      received = new Map(lists.map(({ session_id, plugins }) => [session_id, plugins]));
      undelivered = new Map(lists.flatMap(({ session_id, plugins_remaining }) => (plugins_remaining === undefined ? [] : [[session_id, plugins_remaining] as const])));
    }
    for (const { session_id, state } of sessions) {
      if (state === "paused") continue;
      if (state !== "running") forget(session_id);
      else if (!isUsed()) going.push(follow(session_id, "none"));
      // 受け取る前と、読めなかった回は、前に置いたものを残す
      else if (received !== null) going.push(follow(session_id, wantedOf(session_id)));
    }
    if (received !== null) going.push(copies.sweep([...received.values()].flat()).catch(() => problem("session_plugins_not_swept")));
    await Promise.all(going);
  };

  /** 会話を起こす前に置く。まだ一覧を受け取っていなければ、今あるものを残して置き場だけを用意する。投げず、待ちすぎない */
  const placeForStart = async (sessionId: string): Promise<void> => {
    // コンテナを作り直していれば、置いたものも消えている
    forget(sessionId);
    const plugins: Wanted = !isUsed() ? "none" : received === null ? "all" : wantedOf(sessionId);
    const placing = follow(sessionId, plugins);
    const mayFetch = typeof plugins !== "string" && plugins.length > 0;
    await (mayFetch ? Promise.race([placing, deps.wait(START_WAIT_MS)]) : placing);
  };

  const unreported = (): AuditPlacedPlugins =>
    [...placed]
      .filter(([sessionId, plugins]) => reported.get(sessionId) !== JSON.stringify(plugins))
      .slice(0, PLACED_SESSIONS_MAX)
      .map(([session_id, plugins]) => ({ session_id: session_id as AuditPlacedPlugins[number]["session_id"], plugins }));
  const sent = (reports: AuditPlacedPlugins): void => {
    for (const { session_id, plugins } of reports) reported.set(session_id, JSON.stringify(plugins));
  };

  /**
   * 今使う一覧のうち、置けなかったもの。名前・SHA・理由の組ごとに、置けなかったセッションをまとめる。
   * remaining は、上限で plugins に載せなかったものと、サーバーが上限で渡さなかったものの、セッションごとの残りの数
   */
  const unplacedNow = (): { readonly plugins: UnplacedPlugins; readonly remaining: UnplacedPluginsRemaining } => {
    type Failure = UnplacedPlugins[number];
    const found = new Map<string, Failure>();
    const rest = new Map(undelivered);
    // 配置が終わった順でなく、受け取った一覧の順に読む。上限で切るセッションが、取得の速さで変わらない
    for (const id of received?.keys() ?? []) {
      const reasons = unplaced.get(id);
      if (reasons === undefined) continue;
      const sessionId = id as Failure["session_ids"][number];
      for (const plugin of wantedOf(sessionId)) {
        const reason = reasons.get(copyOf(plugin));
        if (reason === undefined) continue;
        const { name, commit_sha } = plugin;
        const key = JSON.stringify([name, commit_sha, reason]);
        const listed = found.get(key);
        const hasRoom = listed === undefined ? found.size < PLUGINS_MAX : listed.session_ids.length < SESSION_CONTAINERS_MAX;
        if (hasRoom) found.set(key, { name, commit_sha, reason, session_ids: [...(listed?.session_ids ?? []), sessionId] });
        else rest.set(sessionId, (rest.get(sessionId) ?? 0) + 1);
      }
    }
    return { plugins: [...found.values()], remaining: [...rest].map(([id, remaining]) => ({ session_id: id as Failure["session_ids"][number], remaining })) };
  };

  return { placeSessionPlugins, placeForStart, unreported, sent, unplacedNow };
}
