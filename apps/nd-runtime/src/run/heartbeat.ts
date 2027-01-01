import { type HeartbeatContainers, type HeartbeatPlace, heartbeatRequest, type HeartbeatRequest, type HeartbeatResponse, heartbeatResponse, type HeartbeatSession, STATUS_BATCH_MAX } from "@nd-factory/contracts/machine-endpoint";
import { isSessionContainer, PLACES_MAX } from "@nd-factory/contracts/rows/local";
import { sendSigned } from "../client.ts";
import { type CollectorContext, dockerContainerStates } from "../collect.ts";
import { type ContainerScan, keyOf } from "../conversations.ts";
import { isMachineStopped, readStopMark } from "../pc-stops.ts";
import type { RuntimeContainer } from "../runtime-container.ts";
import type { RuntimeUpdater } from "../runtime-update.ts";
import { malformedAsks, unreadRepositories, waitingPlaces } from "../session-approvals.ts";
import type { SessionContainersState } from "../session-containers.ts";
import type { SessionNotice } from "../sessions.ts";
import { readState, updateState } from "../state.ts";
import type { Approvals } from "./approvals.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import type { DevWatch } from "./dev-watch.ts";
import type { Link, Step } from "./link.ts";
import { type Notices, waitFields } from "./notices.ts";
import type { Queues } from "./queues.ts";
import type { Readings } from "./readings.ts";
import type { Sessions } from "./sessions.ts";
import type { Stops } from "./stops.ts";
import type { Storage } from "./storage.ts";

// ハートビート。手元の様子を 1 つにまとめて送り、応答が知らせたものを領域へ配る

const SESSIONS_MAX = 50;
/**
 * ハートビートに載せる置き場を選ぶ。サーバーは載っていない置き場を消えたとみなすので、動いているものを先に、残りを最後に動いていたのが新しい順に載せる。
 * 上限で消えていない置き場を落としたら、全部ではない印を付ける。落としたのが消えた置き場だけなら、消えたとみなされて正しいので付けない
 */
const placesToSend = (places: readonly HeartbeatPlace[]): Pick<HeartbeatRequest, "places" | "places_partial"> => {
  const sorted = [...places].sort((a, b) => Number(b.state === "running") - Number(a.state === "running") || Date.parse(b.last_seen_at) - Date.parse(a.last_seen_at));
  return { places: sorted.slice(0, PLACES_MAX), ...(sorted.slice(PLACES_MAX).some(({ state }) => state !== "removed") ? { places_partial: true } : {}) };
};
/** セッションのコンテナの欄。残りの数は `containers` の外に載せる（前の版の API は、`containers` の中の知らない項目を断る） */
const containersToSend = ({ sessions_remaining: remaining, ...containers }: SessionContainersState): Pick<HeartbeatRequest, "containers" | "session_containers_remaining"> => ({
  containers,
  ...(remaining === undefined ? {} : { session_containers_remaining: remaining }),
});
/** 止める合図の後の、最後のハートビートを待つ長さ */
const GOODBYE_WAIT_MS = 5_000;
/** 裏で読んだ手元の様子を、読み終えてから使える長さ。送れない間に古くなったら読み直す */
const FACTS_FRESH_MS = 30_000;

export type HeartbeatDeps = {
  readonly link: Link;
  readonly collector: CollectorContext;
  readonly runtimeContainer: RuntimeContainer;
  readonly updater: RuntimeUpdater;
  readonly readings: Readings;
  readonly dev: DevWatch;
  readonly sessions: Sessions;
  readonly notices: Notices;
  readonly approvals: Approvals;
  readonly queues: Queues;
  readonly storage: Storage;
  readonly stops: Stops;
  readonly areas: () => readonly RunArea[];
};

function createPlaceReader({ now, muted, status }: RunBase, { collector, readings, dev }: Pick<HeartbeatDeps, "collector" | "readings" | "dev">) {
  /** 置き場 1 つの今の様子。見た時刻と変わった時刻を覚える */
  const placeOf = (container: ContainerScan["containers"][number], states: ReadonlyMap<string, HeartbeatPlace["state"] | "paused">, frozen: boolean, at: number): HeartbeatPlace => {
    const previous = readings.placeSeen.get(container.container_id);
    const docker = container.docker_container_id;
    const actual = docker === undefined ? (previous?.state ?? "running") : (states.get(docker) ?? "removed");
    // 凍ったセッションの会話とプロセスは残っているので、止まったとは知らせない。人が自分で凍らせた開発コンテナは、今までどおり止まったものとする
    const state: HeartbeatPlace["state"] = actual !== "paused" ? actual : frozen ? "running" : "stopped";
    const seenAt = state === "running" ? at : (previous?.at ?? container.changed_at ?? at);
    // 初めて見た置き場は、ディレクトリの変更の時刻を変わった時刻にする
    const changedAt = previous === undefined ? (container.changed_at ?? at) : previous.state === state ? previous.changedAt : at;
    readings.placeSeen.set(container.container_id, { at: seenAt, state, changedAt });
    return { container_id: container.container_id, container_name: container.container_name, state, last_seen_at: new Date(seenAt).toISOString() };
  };

  /**
   * 開発コンテナの置き場のすべて。ハートビートの `places` には、ここから `placesToSend` が選んだものを載せる。収集コンテナで読めなかった回と `docker ps` を打てなかった回は載せない（サーバーは前の値を保つ）。
   * 状態は `container.json` の Docker のコンテナの ID を `docker ps -a` と照合して決め、`container.json` が無ければ前の値か `running` にする
   */
  return async (): Promise<HeartbeatPlace[] | undefined> => {
    // 一時停止の間は places を載せない（サーバーは前の値を保つ）。収集コンテナへも何も打たない
    if (muted || status.paused || readings.containerScan === null) return undefined;
    // フロントで選んだ開発コンテナがあれば、収集コンテナを読めない回も、前に読めた置き場と合わせて載せる。収集コンテナをまだ読めていなければ、その置き場が消えたと伝えないよう載せない
    if (!readings.collectorOk && !(dev.used() && (readings.collectorLast !== null || readings.collectorState === "not_used"))) return undefined;
    const states = await dockerContainerStates(collector);
    if (states === null) return undefined;
    const at = now();
    const isPaused = ({ container_id: id, docker_container_id: docker }: { container_id: string; docker_container_id?: string | undefined }): boolean => isSessionContainer(id) && docker !== undefined && states.get(docker) === "paused";
    readings.pausedPlaces = new Set(readings.containerScan.containers.filter(isPaused).map(({ container_id }) => container_id));
    return readings.containerScan.containers.map((container) => placeOf(container, states, isPaused(container), at));
  };
}

/** ハートビートに載せる会話。答えを待つもの・終わったもの・今あるものの順に並べる */
function createSessionList({ readings, notices }: Pick<HeartbeatDeps, "readings" | "notices">) {
  const { reportedAll } = readings;
  const { noticeKey, isGone, isUnreported, isBlocked, openQuestions, unsentCommandsOf, sessionStateOf, blockedSessions, endedSessions } = notices;
  /** 今ある会話 1 つ */
  const presentOf = (notice: SessionNotice, containerName: string | undefined, readAt: string): HeartbeatSession => {
    const questions = isGone(notice) ? [] : openQuestions(notice.containerId, notice.sessionId);
    const state = sessionStateOf(notice, readAt);
    const previous = notice.continues?.at(-1);
    const commands = isGone(notice) ? undefined : unsentCommandsOf(notice);
    return {
      container_id: notice.containerId,
      ...(containerName === undefined ? {} : { container_name: containerName }),
      session_id: notice.sessionId,
      name: notice.name,
      role: notice.role,
      started_at: notice.startedAt,
      ...(notice.ndfVersion === undefined ? {} : { ndf_version: notice.ndfVersion }),
      ...(questions.length === 0 ? {} : { open_questions: questions }),
      ...(state === undefined ? {} : { state }),
      ...(previous === undefined ? {} : { continues: previous }),
      ...(commands === undefined ? {} : { commands }),
    };
  };
  return (readAt: string): HeartbeatSession[] => {
    const names = new Map((readings.containerScan?.reported ?? []).map((n) => [keyOf(n.containerId, n.sessionId), n.containerName]));
    const ended = endedSessions().map(({ session: { open_questions: _closed, ...session } }): HeartbeatSession => ({ ...session, state: { kind: "ended", at: readAt } }));
    // プロセスの無くなった会話はファイルが残り続けるので、終わったと知らせた後は載せない
    const listed = reportedAll().filter((notice) => (!isGone(notice) || isUnreported(notice)) && !isBlocked(notice.containerId, notice.sessionId));
    const blocked = blockedSessions().map(
      ({ session: { open_questions: _closed, ...session } }): HeartbeatSession => ({
        ...session,
        state: { kind: "waiting", at: readAt, ...waitFields(notices.waiting("organizer").get(session.container_id)!) },
      }),
    );
    const present = listed.map((notice) => presentOf(notice, names.get(noticeKey(notice)), readAt));
    return [...blocked, ...ended, ...present].slice(0, SESSIONS_MAX);
  };
}

/** ハートビートの、どの回にも載せる中身を組み立てる */
function createBody({ initial, muted, now, status }: RunBase, deps: Pick<HeartbeatDeps, "updater" | "readings" | "dev" | "notices" | "approvals" | "storage">) {
  const { updater, readings, dev, approvals, storage } = deps;
  const { pendingStatuses } = readings;
  const sessionsAt = createSessionList(deps);
  return (places: ReturnType<typeof placesToSend>, unverified: boolean): HeartbeatRequest => {
    const readAt = new Date(now()).toISOString();
    // 一時停止の間は、在ることも送らない（sessions と statuses を空にする）
    const quiet = muted || status.paused;
    const sessions = quiet ? [] : sessionsAt(readAt);
    const statuses = quiet ? [] : pendingStatuses().slice(0, STATUS_BATCH_MAX).map((s) => ({ ...s.item, read_at: readAt }));
    const rejected = readings.containerScan?.rejected ?? [];
    const waiting = approvals.waiting();
    const malformed = malformedAsks(waiting ?? []);
    const unreadNames = unreadRepositories(waiting ?? []);
    const nodeProblem = updater.nodeSwitchProblem();
    const ownService = updater.ownService();
    const skillsRemaining = deps.notices.skillsRemainingOf(sessions);
    const questionsRemaining = deps.notices.questionsRemainingOf(sessions);
    return heartbeatRequest.parse({
      sessions,
      ...places,
      ...(statuses.length > 0 ? { statuses } : {}),
      // 会話を送らない設定（muted）でも、セッションの承認は知らせる。変わらなくても毎回載せるので、サーバーが 1 回の書き込みに失敗しても次の回が同じ所から続く
      ...(status.paused || waiting === null ? {} : { approvals_waiting: waitingPlaces(waiting), ...(malformed.length === 0 ? {} : { malformed_asks: malformed }), ...(unreadNames.length === 0 ? {} : { approvals_unread_repositories: unreadNames }) }),
      paused: status.paused,
      dev_container_input: dev.input,
      // 通り道が開くのを待つ間は異常ではないので、知らせの出ない running で送る。値を足すと、それを知らない前の版の API とフロントが受けられない
      collector: readings.collectorState === "opening" ? "running" : readings.collectorState,
      no_organizer: readings.containerScan?.noOrganizer ?? true,
      rejected_sessions: rejected.filter((item) => item.scope === "session").length,
      key_storage: initial.key_storage,
      ...(unverified ? { reports: ["response_unverified"] } : {}),
      ...(nodeProblem === null ? {} : { node_switch_problem: nodeProblem }),
      ...(ownService === null ? {} : { own_service: ownService }),
      ...storage.report(),
      ...(skillsRemaining.length > 0 ? { session_skills_remaining: skillsRemaining } : {}),
      ...(questionsRemaining.length > 0 ? { open_questions_remaining: questionsRemaining } : {}),
    });
  };
}

/** セッションのコンテナの様子を読み、中を整える */
function createContainers({ dir, muted, status }: RunBase, { link, runtimeContainer, sessions, notices, storage, areas }: Pick<HeartbeatDeps, "link" | "runtimeContainer" | "sessions" | "notices" | "storage" | "areas">) {
  const sessionContainers = sessions.manager;
  const { checkWaits } = notices;
  const { keeper } = storage;

  /** ハートビートの応答が、セッションのコンテナへ置くよう知らせたもの */
  const placeInSessions = (response: HeartbeatResponse, sessions: NonNullable<HeartbeatContainers["sessions"]>): void => {
    if (response.shared_document_places !== undefined) sessionContainers.placeDocuments(response.shared_document_places, sessions);
    if (response.session_numbers !== undefined) sessionContainers.placeSessionNumbers(response.session_numbers, sessions);
    sessionContainers.placeSessionFeatures(sessions);
    if (response.session_projects !== undefined) sessionContainers.placeSessionProjects(response.session_projects, sessions);
    if (response.session_secrets_wanted !== undefined) sessionContainers.giveSecrets(response.session_secrets_wanted, sessions);
  };

  /** 収集コンテナを整えたときに、起こしてよかったか（予備タンクを確かめてあり、PC を休ませていない）。Docker が使えない間は null */
  let collectorKeptFor: boolean | null = null;
  /** ハートビートで送るセッションのコンテナ。一時停止の間は読まない。読んだら、コンテナの中の hook・バトラー・待ちを整える */
  const heartbeatContainers = async (): Promise<SessionContainersState | undefined> => {
    const read = status.paused ? undefined : await sessionContainers.state();
    // 収集コンテナの再起動の設定を外し、止まっていれば起こす（起こすのは予備タンクを確かめた後で、PC を休ませていない間だけ）。
    // Docker が使えるようになった回と、判定が変わった回だけ打つ
    const startable = keeper.allowed() && !(await isMachineStopped(dir));
    if (read?.state !== "ready") collectorKeptFor = null;
    else if (collectorKeptFor !== startable) {
      collectorKeptFor = startable;
      await sessionContainers.keepCollector();
    }
    // サービスの応答を受けてから開く。起きられない新しい版の本体が、収集コンテナを消してから前の版へ戻ることを防ぐ
    if (link.lastOkAtMs !== null) void runtimeContainer.keep();
    const containers = read === undefined ? undefined : { ...read, state: keeper.hostState(read.state) };
    if (containers?.state === "ready") {
      for (const area of areas()) area.dockerReady?.();
      // 登録が済んで Docker を使えると分かったら、セッションと認証が待たずに済むよう、イメージを裏で用意する（#691）
      void sessionContainers.prepareImage();
    }
    sessionContainers.refreshHooks(containers?.sessions ?? []);
    sessionContainers.keepButlers(containers?.sessions ?? []);
    if (!muted) await checkWaits(containers?.sessions ?? []);
    return containers;
  };

  return {
    placeInSessions,
    heartbeatContainers,
    /** Docker につながらない。次に読めたときに、収集コンテナを整え直す */
    dockerLost: (): void => {
      collectorKeptFor = null;
    },
  };
}

/** ハートビートの前に Docker から読んだ手元の様子。`paused` は、読み始めたときに一時停止の間だったか */
type Facts = { readonly paused: boolean; readonly places: HeartbeatPlace[] | undefined; readonly containers: SessionContainersState | undefined };

/**
 * ハートビートの前の Docker の読み取りを、要求の列の外で進める。動いているセッションの数だけ長くなるので、列の中で待つと、その間は会話を送れない（#3520）。
 * 読み始めた回は何も送らず、読み終えたら `waker` で起こして、次の回に送る
 */
function createReadAhead({ now, status, waker }: RunBase, read: () => Promise<Facts>) {
  let ahead: { readonly facts: Promise<Facts>; readAtMs: number | null } | null = null;
  const start = (): void => {
    const started = { facts: read(), readAtMs: null as number | null };
    ahead = started;
    const settle = (): void => {
      started.readAtMs = now();
      waker.wake();
    };
    // 読めなかった失敗は、受け取る回（take）が投げる
    void started.facts.then(settle, settle);
  };
  return {
    isReading: (): boolean => ahead !== null && ahead.readAtMs === null,
    /** 読み終えて、まだ送っていないものがあるか */
    isRead: (): boolean => ahead !== null && ahead.readAtMs !== null,
    /** 読んだ様子を受け取る。`waits` が偽なら、まだ読めていないときは裏で読み始めて null を返す */
    take: async (waits: boolean): Promise<Facts | null> => {
      const taken = ahead;
      ahead = null;
      if (taken !== null && (taken.readAtMs === null || now() - taken.readAtMs <= FACTS_FRESH_MS)) {
        const facts = await taken.facts;
        if (facts.paused === status.paused) return facts;
      }
      if (waits) return await read();
      start();
      return null;
    },
  };
}

export function createHeartbeat(base: RunBase, deps: HeartbeatDeps) {
  const { ctx, dir, log, muted, now, persist, status } = base;
  const { link, updater, readings, notices, queues, storage, stops, areas } = deps;
  const { afterOk, handleFailure } = link;
  const { pendingStatuses, markStatusesSent } = readings;
  const { checkProcesses, rememberReported } = notices;
  const { interruptions } = stops;
  const readPlaces = createPlaceReader(base, deps);
  const heartbeatBody = createBody(base, deps);
  const { placeInSessions, heartbeatContainers, dockerLost } = createContainers(base, deps);

  const ahead = createReadAhead(base, async () => {
    const { paused } = status;
    const places = await readPlaces();
    if (!muted && !status.paused) await checkProcesses(places ?? []);
    return { paused, places, containers: await heartbeatContainers() };
  });
  /** その場で読んで、ほかの要求より先に送るか。最初の 1 本と、PC が休むか終わる前に届けるもの */
  const isHurried = (): boolean => link.lastHeartbeatAtMs === null || areas().some((area) => area.isHurried?.() === true);

  const doHeartbeat = async (): Promise<Step> => {
    const facts = await ahead.take(isHurried());
    if (facts === null) return {};
    const { containers } = facts;
    const places = facts.places === undefined ? {} : placesToSend(facts.places);
    if (places.places !== undefined) readings.lastPlaces = places.places;
    // 休ませた印の写し（pc-stop.md の「止めた印」）。サーバーに届かない間に止めても戻しても、つながった回に今の印が届く
    const stopMark = await interruptions.copy(containers);
    stops.sending();
    const resuming = interruptions.checkedOf(storage.resumes.next(containers));
    const logBatch = await storage.nextLog();
    const base = heartbeatBody(places, (await readState(dir))?.response_unverified === true);
    // 変わったものと、送っていない結果だけを足す
    const body: HeartbeatRequest = {
      ...base,
      ...stops.facts(stopMark),
      ...interruptions.remaining(),
      ...(containers === undefined ? {} : containersToSend(containers)),
      ...(resuming.length === 0 ? {} : { resume_sessions: [...resuming] }),
      ...Object.assign({}, ...areas().map((area) => area.heartbeat?.())) as Partial<HeartbeatRequest>,
      ...storage.fields(stopMark, logBatch?.lines ?? []),
    };
    const sentAt = now();
    link.mark("heartbeat");
    link.wakePending = false;
    for (const area of areas()) area.sending?.();
    // 断られても、ここでは何もしない: 送れなかった理由によらず、下で送る前の印に戻し、間を空けて今の様子を送り直す
    const result = await sendSigned("heartbeats/create", body, ctx, () => undefined);
    await updater.responded(result);
    if (result.kind !== "ok") {
      stops.notSent(body);
      return handleFailure(result);
    }
    link.lastHeartbeatAtMs = sentAt;
    if (body.reports !== undefined) await updateState(dir, ({ response_unverified: _reported, ...state }) => state);
    rememberReported(body, containers);
    queues.observeStandby(containers);
    const response = heartbeatResponse.safeParse(result.body).data;
    await stops.replied(body, response);
    if (response !== undefined) {
      const heardSessions = containers?.sessions ?? [];
      for (const area of areas()) area.heard?.(response, heardSessions);
      placeInSessions(response, heardSessions);
    }
    await storage.replied(body, response, logBatch?.cursor ?? null);
    // 送り終えたと覚える（変わるまで送り直さない）
    markStatusesSent(pendingStatuses().slice(0, body.statuses?.length ?? 0));
    for (const area of areas()) area.reported?.(body);
    await persist();
    await afterOk();
    return {};
  };

  /** 止める合図の後に、止まる理由を載せた最後のハートビートを 1 回送る（disk-space.md の「連絡が途絶えたとき」）。送れなくても待ちすぎない */
  const sayGoodbye = async (): Promise<void> => {
    try {
      // 印の無いハートビートは休ませていないことを表すので、最後の回にも印の写しを載せる
      const body: HeartbeatRequest = { ...heartbeatBody({}, false), ...stops.facts(await readStopMark(dir).catch(() => null)), offline_reason: (await isMachineStopped(dir)) ? "user_stopped" : "shutdown" };
      // 断られても、ここでは何もしない: 終わる直前なので送り直さず、下で goodbye_not_sent に残す
      const sent = await Promise.race([sendSigned("heartbeats/create", body, ctx, () => undefined).then((result) => result.kind), new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), GOODBYE_WAIT_MS).unref())]);
      if (sent !== "ok") log("goodbye_not_sent", { reason: sent });
    } catch {
      log("goodbye_not_sent", { reason: "error" });
    }
  };

  return {
    sayGoodbye,
    /** 裏で手元の様子を読んでいて、まだ送れないか */
    isReading: (): boolean => ahead.isReading() && !isHurried(),
    isHurried,
    /** Docker につながらない。次のハートビートで、止まったセッションと収集コンテナを見直す */
    dockerLost: (): void => {
      interruptions.dockerLost();
      dockerLost();
    },
    area: { steps: { heartbeat: doHeartbeat }, unreported: ahead.isRead } satisfies RunArea as RunArea,
  };
}
