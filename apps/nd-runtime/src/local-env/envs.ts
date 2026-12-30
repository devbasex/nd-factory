import { type LocalEnvDefinition, parseLocalEnvDefinition } from "@nd-factory/contracts/local-env-definition";
import type { CommandRunner } from "../command.ts";
import { sleptBetween } from "../power-watch.ts";
import { SHORT_MS } from "../session-containers.ts";
import type { CodeSource } from "./code.ts";
import { checked, gateContainer, linesOf, LOCAL_ENV_LABEL, localEnvNetwork, removeContainers } from "./containers.ts";
import { localEnvUrl } from "./gate.ts";
import { type EnvContainer, hasCrashed, isIdle, lastRequestAt, lastSessionEnded, machineRestarted, type ProjectSession, readContainers, readMemory } from "./lifetime.ts";
import { gatePorts } from "./port.ts";
import { type LocalEnvRecord, type LocalEnvStatus, readLocalEnvRecords, writeLocalEnvRecords } from "./records.ts";
import { type LocalEnvDeps, type LocalEnvStart, startLocalEnv } from "./start.ts";

// 検証環境を起こす・止める・消す・状態を読む所と、寿命の決まり（docs/nd-factory/local-environment.md の「持ち主と寿命」「メモリ」）。
// `nd-app`・API の頼み・セッションと PC の停止とは、run/local-envs.ts がつなぐ

/** PC で同時に動かす数の上限 */
const RUNNING_MAX = 2;

export type StopReason = NonNullable<LocalEnvStatus["reason"]>;
export type LocalEnvGiven = { readonly project_id: string; readonly definition: unknown; readonly source: CodeSource };
export type LocalEnvStopped = { readonly name: string; readonly project_id: string; readonly reason: StopReason };

const servicesOf = (record: LocalEnvRecord): LocalEnvDefinition["services"] => {
  const parsed = parseLocalEnvDefinition(record.definition);
  return parsed.ok ? parsed.definition.services : {};
};

/** 検証環境のラベルを持つ資源を並べて消す。無ければ何もしない */
async function removeLabeled(docker: CommandRunner, env: string, list: readonly string[], remove: readonly string[]): Promise<void> {
  const found = linesOf(checked(await docker([...list, "--quiet", "--filter", `label=${LOCAL_ENV_LABEL}=${env}`], { timeoutMs: SHORT_MS }), "docker_failed"));
  if (found.length > 0) checked(await docker([...remove, ...new Set(found)], { timeoutMs: SHORT_MS }), "docker_failed");
}

/** 検証環境の覚え書き。変えるたびに `dir` へ書く */
async function openBook(dir: string) {
  const records = new Map((await readLocalEnvRecords(dir)).map((record) => [record.name, record]));

  // 書けなくても、動いている間はメモリの値で判定する
  let saving: Promise<unknown> = Promise.resolve();
  const save = async (): Promise<void> => {
    saving = saving.then(async () => await writeLocalEnvRecords(dir, [...records.values()]));
    await saving;
  };
  const put = async (record: LocalEnvRecord): Promise<void> => {
    records.set(record.name, record);
    await save();
  };
  const patch = async (name: string, fields: Partial<LocalEnvRecord>): Promise<void> => {
    const record = records.get(name);
    if (record !== undefined) await put({ ...record, ...fields });
  };
  const forget = async (name: string): Promise<void> => {
    records.delete(name);
    await save();
  };
  const markUsed = async (name: string, atMs: number): Promise<void> => {
    const record = records.get(name);
    if (record?.phase === "running" && record.used_at < atMs) await patch(name, { used_at: atMs });
  };
  return { records: records as ReadonlyMap<string, LocalEnvRecord>, put, patch, forget, markUsed };
}

/** 名前ごとに、操作を頼まれた順に並べる */
function createOrder() {
  const tails = new Map<string, Promise<unknown>>();
  /** 同じ検証環境の操作を 1 つずつ行う */
  const inOrder = <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const next = (tails.get(name) ?? Promise.resolve()).then(work);
    tails.set(
      name,
      next.catch(() => undefined),
    );
    return next;
  };
  return inOrder;
}

type Book = Awaited<ReturnType<typeof openBook>>;

/** 覚え書きと Docker の今を突き合わせ、止め、状態を組み立てる */
function createKeeper(docker: CommandRunner, { records, patch }: Book) {
  /** 覚え書きを Docker の今に合わせる。動いているときだけ、そのコンテナを返す */
  const settle = async (name: string): Promise<ReadonlyMap<string, EnvContainer> | null> => {
    const record = records.get(name);
    if (record?.phase === "starting") {
      await removeContainers(docker, name);
      await patch(name, { phase: "failed" });
    }
    if (record?.phase !== "running") return null;
    const containers = await readContainers(docker, name);
    if (!machineRestarted(containers.get(gateContainer(name)), record.gate_started_at)) return containers;
    await removeContainers(docker, name);
    await patch(name, { phase: "stopped", reason: "machine" });
    return null;
  };

  /** 今のメモリを測って覚える。測れなければ前の値を残す */
  const measure = async (name: string, containers: ReadonlyMap<string, EnvContainer>): Promise<void> => {
    const memory = await readMemory(docker, name, servicesOf(records.get(name)!), containers);
    if (memory !== null) await patch(name, { memory_mb: memory });
  };

  const halt = async (name: string, reason: StopReason, containers: ReadonlyMap<string, EnvContainer> | null): Promise<void> => {
    // 量は次に「動かす」ときの目安でしかないので、測れなくても止める
    if (containers !== null) await measure(name, containers).catch(() => undefined);
    await removeContainers(docker, name);
    await patch(name, { phase: "stopped", reason });
  };

  const view = async (name: string, state: LocalEnvStatus["state"]): Promise<LocalEnvStatus> => {
    const port = (await gatePorts(docker)).get(localEnvNetwork(name));
    const record = records.get(name);
    const codeAt = record?.code_at ?? null;
    return {
      name,
      state,
      reason: state === "stopped" ? (record?.reason ?? null) : null,
      memory_mb: record?.memory_mb ?? null,
      storage_mb: null,
      urls: { local: port === undefined ? null : localEnvUrl(name, port), tailnet: null },
      code_at: codeAt === null ? null : new Date(codeAt).toISOString(),
    };
  };
  const statusNow = async (name: string): Promise<LocalEnvStatus> => {
    const containers = await settle(name);
    if (containers === null) return await view(name, records.get(name)?.phase === "failed" ? "failed" : "stopped");
    await measure(name, containers);
    return await view(name, hasCrashed(name, servicesOf(records.get(name)!), containers) ? "failed" : "running");
  };
  return { settle, halt, view, statusNow };
}

type Keeper = ReturnType<typeof createKeeper>;

/** 起こす。`raise` が終わったら、取った分を `release` で返す */
function createRaiser(deps: LocalEnvDeps, { records, put, patch, forget }: Book, { settle }: Keeper) {
  const { docker, now } = deps;
  /** 数の上限に数える、起こしている途中のもの */
  const reserved = new Set<string>();

  /** 数の上限に空きがあれば、起こす分を取って null を返す。無ければ、動いているものの名前を返す */
  const reserve = async (name: string): Promise<readonly string[] | null> => {
    // 読んでいる間に起き終わったものを落とさないよう、読む前の分も数える
    const before = [...reserved];
    const listed = checked(await docker(["ps", "--filter", `label=${LOCAL_ENV_LABEL}`, "--format", `{{.Label "${LOCAL_ENV_LABEL}"}}`], { timeoutMs: SHORT_MS }), "docker_failed");
    const others = new Set([...linesOf(listed), ...before, ...reserved]);
    others.delete(name);
    if (others.size >= RUNNING_MAX) return [...others].sort();
    reserved.add(name);
    return null;
  };

  const raise = async (name: string, given: LocalEnvGiven | null): Promise<LocalEnvStart> => {
    const refused = { ok: false, replaced: false, copied: false } as const;
    await settle(name);
    const previous = records.get(name);
    const project = given?.project_id ?? previous?.project_id;
    if (project === undefined) return { ...refused, code: "definition", details: [] };
    const others = await reserve(name);
    if (others !== null) return { ...refused, code: "too_many", details: others };

    const definition = given === null ? previous?.definition : given.definition;
    const startedAt = now();
    const blank = { gate_started_at: null, code_at: null, memory_mb: null, definition: null, used_at: startedAt, started_at: startedAt };
    await put({ ...blank, ...previous, name, project_id: project, phase: "starting", reason: null });
    const result = await startLocalEnv(deps, { env: name, definition, source: given?.source ?? null });
    if (!result.ok && !result.replaced) {
      // 動いていたものには触れていないので、そのまま続ける。初めてなら、起こすものがまだ無い
      if (previous === undefined) await forget(name);
      else await patch(name, previous.phase === "running" ? previous : { ...previous, phase: "failed", reason: null });
      return result;
    }
    const gate = result.ok ? (await readContainers(docker, name)).get(gateContainer(name)) : undefined;
    await patch(name, {
      phase: result.ok ? "running" : "failed",
      definition,
      started_at: startedAt,
      used_at: now(),
      gate_started_at: gate?.startedAt ?? null,
      ...((result.ok ? given !== null : result.copied) ? { code_at: startedAt } : {}),
    });
    return result;
  };
  return { raise, release: (name: string): void => void reserved.delete(name) };
}

/** 止める決まり */
function createJudge({ docker, now }: LocalEnvDeps, { records, markUsed }: Book, { settle, halt }: Keeper) {
  /** 止める決まりに当たれば止める。止まっていたと分かったものも返す */
  const judge = async (name: string, sessionsOf: (projectId: string) => readonly ProjectSession[]): Promise<LocalEnvStopped | null> => {
    if (records.get(name)?.phase !== "running") {
      await settle(name);
      return null;
    }
    const containers = await settle(name);
    const { project_id, started_at, used_at } = records.get(name)!;
    const stopped = (reason: StopReason): LocalEnvStopped => ({ name, project_id, reason });
    if (containers === null) return stopped("machine");
    const stop = async (reason: StopReason): Promise<LocalEnvStopped> => {
      await halt(name, reason, containers);
      return stopped(reason);
    };
    if (lastSessionEnded(sessionsOf(project_id), started_at)) return await stop("last_session");
    if (!isIdle(used_at, now())) return null;
    const requestedAt = await lastRequestAt(docker, name);
    if (requestedAt !== null) await markUsed(name, requestedAt);
    return isIdle(records.get(name)!.used_at, now()) ? await stop("idle") : null;
  };
  return judge;
}

export type LocalEnvs = Awaited<ReturnType<typeof createLocalEnvs>>;
/** `dir` は状態ディレクトリ。名前がプロジェクトごとに違うことは、呼ぶ側が守る */
export async function createLocalEnvs(deps: LocalEnvDeps & { readonly dir: string }) {
  const { dir, docker, now } = deps;
  const book = await openBook(dir);
  const { records, patch, forget, markUsed } = book;
  const keeper = createKeeper(docker, book);
  const { settle, halt, view, statusNow } = keeper;
  const { raise, release } = createRaiser(deps, book, keeper);
  const judge = createJudge(deps, book, keeper);
  const inOrder = createOrder();
  /** 起こす頼みを受けて、まだ終えていないもの */
  const starting = new Set<string>();
  /** 前に判定した時刻。スリープの見分けに使う */
  const checkedAt = new Map<string, number>();

  return {
    /** 覚えている検証環境。止まっているものも含む */
    list: (): readonly Pick<LocalEnvRecord, "name" | "project_id" | "phase" | "reason">[] => [...records.values()].map(({ name, project_id, phase, reason }) => ({ name, project_id, phase, reason })),

    /** 起こす。`given` が null なら、前に写したコードと環境定義で起こす。もう 2 つ動いていれば、動いているものの名前を添えて too_many で断る */
    start: async (name: string, given: LocalEnvGiven | null): Promise<LocalEnvStart> => {
      starting.add(name);
      return await inOrder(name, async () => {
        starting.add(name);
        try {
          return await raise(name, given);
        } finally {
          starting.delete(name);
          release(name);
        }
      });
    },

    /** 止める。データは残る。もう止まっていれば、前の理由のままにする */
    stop: async (name: string, reason: StopReason): Promise<LocalEnvStatus> =>
      await inOrder(name, async () => {
        const containers = await settle(name);
        const phase = records.get(name)?.phase;
        if (phase === "running" || phase === "failed") await halt(name, reason, containers);
        return await view(name, "stopped");
      }),

    /** データも、組み立てたイメージも消す。途中で失敗したら覚え書きを残すので、もう一度打てる */
    remove: async (name: string): Promise<void> =>
      await inOrder(name, async () => {
        await removeContainers(docker, name);
        await patch(name, { phase: "stopped", reason: "user" });
        await removeLabeled(docker, name, ["volume", "ls"], ["volume", "rm"]);
        await removeLabeled(docker, name, ["network", "ls"], ["network", "rm"]);
        await removeLabeled(docker, name, ["image", "ls"], ["image", "rm"]);
        await forget(name);
      }),

    /** `nd-app status --json` の形の状態。起こしている間は、終わるのを待たずに preparing を返す */
    status: async (name: string): Promise<LocalEnvStatus> => (starting.has(name) ? await view(name, "preparing") : await inOrder(name, async () => await statusNow(name))),

    /** `nd-app` の操作を受けた。使っているものに数える */
    used: async (name: string): Promise<void> => await markUsed(name, now()),

    /**
     * 止める決まりに当たる検証環境を止め、止めたものを返す。`projectId` を渡せば、そのプロジェクトの分だけを見る。
     * 5 分より短い間隔で呼ぶ。前の判定から長く空いたらスリープしていたとみて、使っていない時間を今から数え直す
     */
    check: async (sessionsOf: (projectId: string) => readonly ProjectSession[], projectId?: string): Promise<readonly LocalEnvStopped[]> => {
      const at = now();
      const targets = [...records.values()].filter(({ project_id }) => projectId === undefined || project_id === projectId);
      const judged = await Promise.all(
        targets.map(async ({ name }) => {
          const slept = sleptBetween(checkedAt.get(name) ?? at, at) !== null;
          checkedAt.set(name, at);
          if (slept) await markUsed(name, at);
          return await inOrder(name, async () => await judge(name, sessionsOf));
        }),
      );
      return judged.filter((stopped) => stopped !== null);
    },
  };
}
