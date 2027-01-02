import { LOCAL_ENV_CAPACITY_CODES } from "@nd-factory/contracts/rows/local/local-envs";
import type { CommandRunner } from "../command.ts";
import { sleptBetween } from "../power-watch.ts";
import { SHORT_MS } from "../session-containers.ts";
import { type Book, openBook } from "./book.ts";
import { type Cleaned, createEnvCleaner } from "./cleanup.ts";
import type { CodeSource } from "./code.ts";
import { checked, gateContainer, linesOf, LOCAL_ENV_LABEL, localEnvNetwork, removeContainers, removeLabeled } from "./containers.ts";
import { localEnvUrl } from "./gate.ts";
import { imageRefs } from "./images.ts";
import { openLedger } from "./ledger.ts";
import { type EnvContainer, hasCrashed, isIdle, lastRequestAt, lastSessionEnded, machineRestarted, type ProjectSession, readContainers, readMemory } from "./lifetime.ts";
import { gatePorts } from "./port.ts";
import { isUnstarted, type LocalEnvRecord, type LocalEnvStatus, servicesOf } from "./records.ts";
import { createServeKeeper, type ServeKeeper } from "./serve.ts";
import { type LocalEnvDeps, type LocalEnvStart, startLocalEnv } from "./start.ts";
import { type ServeRefusal, tailnetUrl } from "./tailscale.ts";

// 検証環境を起こす・止める・消す・状態を読む所と、寿命の決まり（docs/nd-factory/local-environment.md の「持ち主と寿命」「メモリ」「ストレージ」）。
// `nd-app`・API の頼み・セッションと PC の停止とは、run/local-envs.ts がつなぐ

/** PC で同時に動かす数の上限 */
const RUNNING_MAX = 2;
/** `caches` とコンテナの書き込みの層の上限。超えていたら、次に起こすときに空にする */
const CACHES_MB_MAX = 5000;

/** 覚え書きが無い検証環境の、初めの値 */
const BLANK = { serve: null, tailnet_unavailable: null, gate_started_at: null, code_at: null, memory_mb: null, definition: null, stopped_at: null, storage_mb: null, caches_mb: 0, shortage_mb: null, refused: null, waiting: null } as const;

export type StopReason = NonNullable<LocalEnvStatus["reason"]>;
export type LocalEnvWaiting = NonNullable<LocalEnvStatus["waiting"]>;
export type LocalEnvGiven = { readonly project_id: string; readonly definition: unknown; readonly source: CodeSource };
export type LocalEnvStopped = { readonly name: string; readonly project_id: string; readonly reason: StopReason };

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

/** 覚え書きと Docker の今を突き合わせ、止め、状態を組み立てる */
function createKeeper(docker: CommandRunner, { records, patch, forget }: Book, serves: Pick<ServeKeeper, "release" | "tidy">) {
  /** 覚え書きを Docker の今に合わせ、動いていない検証環境の `serve` を外す。動いているときだけ、そのコンテナを返す */
  const settle = async (name: string): Promise<ReadonlyMap<string, EnvContainer> | null> => {
    const record = records.get(name);
    if (record?.phase === "starting") {
      await removeContainers(docker, name);
      await patch(name, { phase: "failed" });
    }
    if (record?.serve != null) await serves.tidy(name);
    if (record?.phase !== "running") return null;
    const containers = await readContainers(docker, name);
    if (!machineRestarted(containers.get(gateContainer(name)), record.gate_started_at)) return containers;
    await removeContainers(docker, name);
    await patch(name, { phase: "stopped", reason: "machine" });
    await serves.release(name);
    return null;
  };

  /** 今のメモリを測って覚える。測れなければ前の値を残す */
  const measure = async (name: string, containers: ReadonlyMap<string, EnvContainer>): Promise<void> => {
    const memory = await readMemory(docker, name, servicesOf(records.get(name)!.definition), containers);
    if (memory !== null) await patch(name, { memory_mb: memory });
  };

  const halt = async (name: string, reason: StopReason, containers: ReadonlyMap<string, EnvContainer> | null): Promise<void> => {
    // 量は次に「動かす」ときの目安でしかないので、測れなくても止める
    if (containers !== null) await measure(name, containers).catch(() => undefined);
    await removeContainers(docker, name);
    await patch(name, { phase: "stopped", reason });
    await serves.release(name);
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
      storage_mb: record?.storage_mb ?? null,
      urls: { local: port === undefined ? null : localEnvUrl(name, port), tailnet: state === "running" && record?.serve?.phase === "on" ? tailnetUrl(record.serve) : null },
      ...(state !== "running" || record?.tailnet_unavailable == null ? {} : { tailnet_unavailable: record.tailnet_unavailable }),
      code_at: codeAt === null ? null : new Date(codeAt).toISOString(),
      ...(record === undefined ? {} : { last_used_at: new Date(record.used_at).toISOString() }),
      ...(state !== "failed" || record?.shortage_mb == null ? {} : { storage_shortage_mb: record.shortage_mb }),
      ...(state !== "failed" || record?.refused == null ? {} : { refused: record.refused }),
      ...(record?.waiting == null ? {} : { waiting: record.waiting }),
    };
  };
  const statusNow = async (name: string): Promise<LocalEnvStatus> => {
    const containers = await settle(name);
    if (containers === null) {
      const record = records.get(name);
      // 自動で続くものは、始まる前の準備中として出す。止める操作で取り下げられる
      if (record?.waiting?.resumes === true) return await view(name, "preparing");
      return await view(name, record?.phase === "failed" ? "failed" : "stopped");
    }
    await measure(name, containers);
    return await view(name, hasCrashed(name, servicesOf(records.get(name)!.definition), containers) ? "failed" : "running");
  };
  /** 待っている印を外す。起こし始めたことがまだ無ければ、覚え書きごと消す */
  const release = async (name: string): Promise<void> => {
    const record = records.get(name);
    if (record === undefined || record.waiting === null) return;
    if (isUnstarted(record)) await forget(name);
    else await patch(name, { waiting: null });
  };
  return { settle, halt, view, statusNow, release };
}

type Keeper = ReturnType<typeof createKeeper>;

type Content = Pick<LocalEnvRecord, "project_id" | "definition"> & { readonly services: ReturnType<typeof servicesOf> };

/** 起こす中身。渡されなければ、覚えているものを使う。環境定義かコードの写しが無くて起こせなければ、その理由 */
function contentOf(given: LocalEnvGiven | null, previous: LocalEnvRecord | undefined): Content | "definition" | "code_missing" {
  const { project_id, definition } = given ?? previous ?? {};
  if (project_id === undefined) return "definition";
  const services = servicesOf(definition);
  const isCodeGone = given === null && previous?.code_at === null;
  if (isCodeGone && Object.values(services).some(({ code, dockerfile }) => code !== undefined || dockerfile !== undefined)) return "code_missing";
  return { project_id, definition, services };
}

/** 待っても通らない上限で断った理由と、今の値・上限・減らし方。ほかの理由なら null */
function refusedOf(result: LocalEnvStart): LocalEnvRecord["refused"] {
  if (result.ok || result.capacity === undefined) return null;
  const code = LOCAL_ENV_CAPACITY_CODES.find((known) => known === result.code);
  return code === undefined ? null : { code, capacity: result.capacity };
}

/** 起こす。`reserved` は、数の上限に数える起こしている途中のものと、それが使うイメージ。取った分は、`raise` が終わったら呼ぶ側が返す */
function createRaiser(deps: LocalEnvDeps, { records, put, patch, forget }: Book, { settle, release }: Keeper, reserved: Map<string, readonly string[]>, cleaner: Pick<ReturnType<typeof createEnvCleaner>, "dropReplaced">) {
  const { docker, now } = deps;
  /** 動いているか起こしている途中の、ほかの検証環境の名前 */
  const othersOf = async (name: string): Promise<readonly string[]> => {
    // 読んでいる間に起き終わったものを落とさないよう、読む前の分も数える
    const before = [...reserved.keys()];
    const listed = checked(await docker(["ps", "--filter", `label=${LOCAL_ENV_LABEL}`, "--format", `{{.Label "${LOCAL_ENV_LABEL}"}}`], { timeoutMs: SHORT_MS }), "docker_failed");
    const others = new Set([...linesOf(listed), ...before, ...reserved.keys()]);
    others.delete(name);
    return [...others];
  };
  const hasRoom = async (name: string): Promise<boolean> => (await othersOf(name)).length < RUNNING_MAX;
  /** 数の上限に空きがあれば、起こす分を取って null を返す。無ければ、動いているものの名前を返す */
  const reserve = async (name: string, refs: readonly string[]): Promise<readonly string[] | null> => {
    // 読み終えた後に取られた分も数え、空きの確かめと取るのを続けて行う
    const others = new Set([...(await othersOf(name)), ...reserved.keys()]);
    others.delete(name);
    if (others.size >= RUNNING_MAX) return [...others].sort();
    reserved.set(name, refs);
    return null;
  };

  /** 動いていたものに触れずに断られた後の覚え書き */
  const putBack = async (name: string, previous: LocalEnvRecord | undefined, definition: unknown, result: Extract<LocalEnvStart, { ok: false }>): Promise<void> => {
    const refused = refusedOf(result);
    // 動いていたものには触れていないので、そのまま続ける。初めてなら、起こすものがまだ無い。上限で断ったときだけは、今の値・上限・減らし方を出せるように残す
    if (previous?.phase === "running") await patch(name, previous);
    else if (previous === undefined && refused === null) await forget(name);
    // 段階が戻るのを待つだけなら、起動できなかったことにしない
    else if (result.code === "storage_recovering") await patch(name, { ...previous, phase: "stopped" });
    // 大きすぎたイメージは消すので、それを使う環境定義を覚えない
    else await patch(name, { ...(previous ?? { definition: result.code === "images_too_large" ? null : definition }), phase: "failed", reason: null, shortage_mb: result.shortageMb ?? null, refused });
  };

  /** 起こし終えたか、起こす途中で失敗した後の覚え書き */
  const putResult = async (name: string, isUp: boolean, fields: Partial<LocalEnvRecord>): Promise<void> => {
    const gate = isUp ? (await readContainers(docker, name)).get(gateContainer(name)) : undefined;
    await patch(name, { ...fields, phase: isUp ? "running" : "failed", used_at: now(), gate_started_at: gate?.startedAt ?? null });
  };

  const raise = async (name: string, given: LocalEnvGiven | null, onPreparing: () => void): Promise<LocalEnvStart> => {
    const refused = { ok: false, replaced: false, copied: false } as const;
    await settle(name);
    await release(name);
    const previous = records.get(name);
    const content = contentOf(given, previous);
    if (typeof content === "string") return { ...refused, code: content, details: [] };
    const { project_id, definition, services } = content;
    const others = await reserve(name, imageRefs(name, services));
    if (others !== null) return { ...refused, code: "too_many", details: others };

    const startedAt = now();
    await put({ ...BLANK, used_at: startedAt, started_at: startedAt, ...previous, name, project_id, phase: "starting", reason: null, shortage_mb: null, refused: null, tailnet_unavailable: null });
    onPreparing();
    const dropCaches = (previous?.caches_mb ?? 0) > CACHES_MB_MAX;
    const result = await startLocalEnv(deps, { env: name, definition, source: given?.source ?? null, dropCaches, tailnetHost: previous?.serve?.phase === "on" ? previous.serve.host : null });
    if (!result.ok && !result.replaced) {
      await putBack(name, previous, definition, result);
      // 大きすぎるイメージは、期限まで残さない
      if (result.code === "images_too_large") await cleaner.dropReplaced(name, imageRefs(name, services));
      return result;
    }
    const isCopied = result.ok ? given !== null : result.copied;
    await putResult(name, result.ok, { definition, started_at: startedAt, refused: refusedOf(result), ...(dropCaches ? { caches_mb: 0 } : {}), ...(isCopied ? { code_at: startedAt } : {}) });
    if (result.ok) await cleaner.dropReplaced(name, [...imageRefs(name, servicesOf(previous?.definition)), ...imageRefs(name, services)]);
    // 起き直せなかったので、前に張った `serve` を外す
    else await settle(name);
    return result;
  };
  return { raise, hasRoom };
}

/** 止める決まり */
function createJudge({ docker, now, space }: LocalEnvDeps, { records, markUsed }: Book, { settle, halt }: Keeper) {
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
    if (space.stage() === "stop") return await stop("storage");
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
export async function createLocalEnvs(given: Omit<LocalEnvDeps, "onImageAdded"> & { readonly dir: string; readonly tailscale: CommandRunner }) {
  const { dir, docker, tailscale, now } = given;
  const book = await openBook(dir, now);
  const ledger = await openLedger(dir, now);
  const deps: LocalEnvDeps = { ...given, onImageAdded: ledger.addImage };
  const { records, put, patch, forget, markUsed } = book;
  const serves = createServeKeeper(deps, tailscale, book);
  const keeper = createKeeper(docker, book, serves);
  const { settle, halt, view, statusNow, release } = keeper;
  // 自動で続く待ちは、nd-app の頼みが共有の場所に残っていて、読み直したときに待ち直す
  for (const { name, waiting } of [...book.records.values()]) if (waiting?.resumes === true) await release(name);
  const judge = createJudge(deps, book, keeper);
  const inOrder = createOrder();
  /** 起こす頼みを受けて、まだ終えていないもの */
  const starting = new Set<string>();
  const reserved = new Map<string, readonly string[]>();
  const isReserved = (ref: string, except?: string): boolean => [...reserved].some(([name, refs]) => name !== except && refs.includes(ref));
  const cleaner = createEnvCleaner({ docker, now, book, ledger, inOrder, isStarting: (name) => starting.has(name), isReserved });
  const { raise, hasRoom } = createRaiser(deps, book, keeper, reserved, cleaner);
  /** 初めて起きた後に、使っている量を測ったもの */
  const measured = new Set<string>();
  /** 前に判定した時刻。スリープの見分けに使う */
  const checkedAt = new Map<string, number>();

  return {
    /** 覚えている検証環境。止まっているものも含む */
    list: (): readonly Pick<LocalEnvRecord, "name" | "project_id" | "phase" | "reason">[] => [...records.values()].map(({ name, project_id, phase, reason }) => ({ name, project_id, phase, reason })),

    /** 起こす。`given` が null なら、前に写したコードと環境定義で起こす。もう 2 つ動いていれば、動いているものの名前を添えて too_many を返す。準備中になったら `onPreparing` を呼ぶ */
    start: async (name: string, given: LocalEnvGiven | null, onPreparing: () => void = () => undefined): Promise<LocalEnvStart> => {
      starting.add(name);
      return await inOrder(name, async () => {
        starting.add(name);
        try {
          return await raise(name, given, onPreparing);
        } finally {
          starting.delete(name);
          reserved.delete(name);
        }
      });
    },

    /** もう 1 つ起こせるか */
    hasRoom,

    /** 待てば空く上限に達して始められなかったことを残す。順番が来たときに `waitingOf` が null を返せば、もう待っていないので残さない */
    hold: async (name: string, project_id: LocalEnvRecord["project_id"], waitingOf: () => LocalEnvWaiting | null): Promise<void> =>
      await inOrder(name, async () => {
        await settle(name);
        const waiting = waitingOf();
        if (waiting === null) return;
        const previous = records.get(name);
        const isRunning = previous?.phase === "running";
        await put({ ...BLANK, used_at: now(), started_at: 0, reason: null, ...previous, name, project_id, phase: isRunning ? "running" : "stopped", shortage_mb: null, refused: null, waiting });
      }),

    /** 自動で続く待ちを取り下げた */
    endWait: async (name: string): Promise<void> =>
      await inOrder(name, async () => {
        if (records.get(name)?.waiting?.resumes === true) await release(name);
      }),

    /** 止める。データは残る。もう止まっていれば、前の理由のままにする */
    stop: async (name: string, reason: StopReason): Promise<LocalEnvStatus> =>
      await inOrder(name, async () => {
        const containers = await settle(name);
        await release(name);
        const phase = records.get(name)?.phase;
        if (phase === "running" || phase === "failed") await halt(name, reason, containers);
        return await view(name, "stopped");
      }),

    /** データも、組み立てたイメージも消す。途中で失敗したら覚え書きを残すので、もう一度打てる */
    remove: async (name: string): Promise<void> =>
      await inOrder(name, async () => {
        await removeContainers(docker, name);
        await patch(name, { phase: "stopped", reason: "user" });
        await serves.release(name);
        await removeLabeled(docker, name, ["volume", "ls"], ["volume", "rm"]);
        await removeLabeled(docker, name, ["network", "ls"], ["network", "rm"]);
        await removeLabeled(docker, name, ["image", "ls"], ["image", "rm"]);
        // 外せないまま覚え書きを消すと、張った `serve` が残り続ける
        await serves.mustRelease(name);
        await forget(name);
      }),

    /** 動いている検証環境に、Tailscale の `serve` を張る。張れたか、もう張ってあれば null。張れなければ、その理由 */
    serve: async (name: string): Promise<ServeRefusal | null> =>
      await inOrder(name, async () => {
        await settle(name);
        return await serves.start(name);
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

    /** 初めて起きた検証環境があれば、次の片付けを待たずに、使っている量を測る。測れなくても、片付けのときに測り直す */
    measureNew: async (): Promise<void> => {
      const unmeasured = [...records.values()].filter(({ name, phase, storage_mb }) => phase === "running" && storage_mb === null && !measured.has(name));
      if (unmeasured.length === 0) return;
      for (const { name } of unmeasured) measured.add(name);
      await cleaner.measure();
    },

    /** 作り直せるものを、上限と期限で消す。`isTight` は、ストレージの段階が「注意」以上か */
    clean: async (isTight: boolean): Promise<Cleaned> => await cleaner.clean(isTight),
  };
}
