import type { OperationDef } from "@nd-factory/contracts/operation";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import type { Logger } from "@nd-factory/core/log";
import { addDenied, judgeVisibility, type ListsRead, type Target, withAuthzLock } from "./authz.ts";
import { bumpGeneration, type GenerationStore } from "./authz-generation.ts";
import type { SessionOwner } from "./api-transport.ts";
import type { CacheStore } from "./cache-store.ts";
import type { Connectivity } from "./connectivity.ts";
import { CREATE, conversationIdOf, conversationRows, overlayQueuedItem, WITHDRAW } from "./conversation.ts";
import { tagOf } from "./crypto.ts";
import { type DeviceDb, nextSeq } from "./db.ts";
import { commitGuarded, dropUnreadableAuthz, type Guard, type GuardedTx, type Owner, prepareGuard } from "./guarded-commit.ts";
import { operationClassOf } from "./operation-classes.ts";
import type { Outbox, OutboxItem } from "./outbox.ts";
import { applyRevocation, holdDenied, planRevocation, readLocalIndex } from "./revocation.ts";
import type { QueueSender } from "./send.ts";
import type { Round, SendEvent } from "./send-round.ts";
import type { SendWait } from "./send-wait.ts";
import type { SnapshotKind } from "./snapshot-kinds.ts";

// そろえ方の起動と段の順（#12 の設計書の「処理の流れ」）。段 1 で見られる範囲をそろえ、段 2 で送り、段 3〜5 で読み直す

export const RELOAD_INTERVAL_MS = 30_000;
const SYNC_LOCK = "nd-sync";
// 保留の書き込みが別の書き込みと競合したときに、同じセッションのままやり直す回数
const DENY_RETRY = 3;

// 一覧は全ページを読み終えた結果にする。date は最後のページの応答の Date ヘッダーの値（読めなければ無し）
export type ListResult<T> =
  | { kind: "ok"; items: T[]; date?: string | null }
  | { kind: "denied" }
  | { kind: "temporary" }
  | { kind: "auth" };

type Snapshot = { kind: SnapshotKind; targetId: string; value: unknown };

// 場所の一覧の写し。名前は、つながらないフロントがプロジェクトの名前を出すのに使う（web-data.md の「端末に保存するもの」）
export type PlacesSnapshot = {
  teams: { id: string }[];
  projects: { project_id: string; team_id: string; name?: string }[];
};

export type ScreenRead =
  | {
      kind: "ok";
      snapshots: Snapshot[];
      // アイテムの 404 を受けた対象
      missing: { kind: SnapshotKind; targetId: string; projectId: string }[];
    }
  | { kind: "temporary" }
  | { kind: "auth" };

type OkRead = Extract<ScreenRead, { kind: "ok" }>;

// フロントの読み出しを送る前に取る番号とセッション。generation は送る前に読んだ失効の世代（読めなければ null）
/** @internal */
export type ReadTicket = { fetchSeq: number; generation: number | null; owner: SessionOwner };

// 読み出しの形は操作を持つ課題が決めるので、関数で受け取る
export type SyncReaders = {
  projects(owner: Owner): Promise<ListResult<{ id: string; teamId: string; name?: string }>>;
  teams(owner: Owner): Promise<ListResult<{ id: string }>>;
  transfers(owner: Owner, teamId: string): Promise<ListResult<{ id: string }>>;
  screen(owner: Owner): Promise<ScreenRead>;
  lists(owner: Owner): Promise<ScreenRead>;
  // 件の対象の 1 件。value が null なら写しの対象だけを返す（読み直せなかった）
  target(owner: Owner, item: OutboxItem): Promise<Snapshot | "temporary" | null>;
};

type RoundReport =
  | { kind: "busy" | "flagged" | "offline" | "no-owner" }
  | { kind: "done" | "stopped" | "failed"; sent: "done" | "stopped" | "skipped"; reloadFailedAt: number | null };

export type SyncDeps = {
  db: DeviceDb;
  outbox: Outbox;
  wait: SendWait;
  cache: CacheStore;
  sender: QueueSender;
  readers: SyncReaders;
  ops?: readonly OperationDef[];
  // このタブのメモリの利用者とセッション
  owner: () => Owner | null;
  // 送る列のキャッシュして送るの件を、読み直した値へ重ねる。無ければ入力の項目を上書きする
  overlay?: (item: OutboxItem, value: unknown) => unknown;
  connectivity: Connectivity;
  document: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  timers: { setInterval(fn: () => void, ms: number): number; clearInterval(id: number): void };
  wallNow: () => number;
  log: Pick<Logger, "info" | "warn">;
  // 記録が新しくなったことを全タブへ知らせる
  notify: () => void;
  onAuth: (owner: SessionOwner) => void;
  onEvent: (event: SendEvent) => void;
  // 回を通し終えた。フロントは端末のデータを読み直す
  onRound?: () => void;
  // 失効の世代（localStorage の nd-authz-gen）
  generation: GenerationStore;
  // 保留を端末のデータベースへ保存できないときの、メモリの保留と合図。無ければ失効の世代を進めて合図だけを送る
  holdInMemory?: (projectId: string) => void | Promise<void>;
};

export type Sync = {
  start(): () => void;
  runOnce(): Promise<RoundReport>;
  // ほかの回が通していれば、終わるのを待ってから通す。待っている間に重ねて呼んだ分は、同じ 1 回にまとめる
  runAfter(): Promise<RoundReport>;
  // フロントの読み出しを送る前に呼ぶ。端末のデータの持ち主が無ければ null
  begin(): Promise<ReadTicket | null>;
  // begin の後に送った読み出しの結果を、段 3〜5 と同じ処理で写しに置き、共有ロックの中で表示を判定して show を呼ぶ
  apply(ticket: ReadTicket, read: OkRead, targets: Target[], show: () => void): Promise<"shown" | "dropped" | "held" | "session">;
  // 直に送った書き込みがプロジェクトへの拒否を受けた。保留を保存してから projects.list を読み直す
  deny(ticket: ReadTicket, projectId: string): Promise<"held" | "memory" | "session">;
  /** @internal 起こした回が終わるのを待つ */
  idle(): Promise<void>;
};

// 回を止める理由
class Stop extends Error {
  override name = "Stop";
}

// 読み直した写しに、送る列のキャッシュして送る件を重ねる。会話の投稿と取り下げは会話の行の並びに先映しし（会話の写しでない
// 値には重ねない）、ほかの件は入力欄の値を写しの値に重ねる
function overlayQueued(item: OutboxItem, value: unknown): unknown {
  if (item.operation !== CREATE && item.operation !== WITHDRAW) return { ...(value as object), ...(item.input as object) };
  const rows = conversationRows(value);
  return rows === null ? value : overlayQueuedItem(rows, item);
}

// 見られる範囲の読み直しと、回を止める照合。どの段からも使う
function createScope(d: SyncDeps) {
  async function guardOf(owner: Owner): Promise<Guard> {
    const guard = await prepareGuard(d.db, owner);
    if (guard === null) throw new Stop("持ち主の照合が外れた");
    return guard;
  }

  function checked<T extends { kind: string }>(result: T, owner: Owner): Exclude<T, { kind: "auth" }> {
    if (result.kind === "auth") {
      d.onAuth(owner);
      throw new Stop("認証の回復を待つ");
    }
    return result as Exclude<T, { kind: "auth" }>;
  }

  // この回で一覧の読み出しが受けた最後の API の Date。段 2 の初回の送信の sentAt に使う
  let roundDate: number | null = null;
  // 時刻は回の持ち主の照合と同じトランザクションで書く。応答を待つ間に別のタブでログインが替わって
  // いれば書かずに回を止める
  async function noteDate<T extends { kind: string; date?: string | null }>(result: T, owner: Owner): Promise<T> {
    const ms = result.kind === "ok" && typeof result.date === "string" ? Date.parse(result.date) : Number.NaN;
    if (!Number.isNaN(ms)) {
      if (!(await d.wait.writeApiTime(owner, ms))) throw new Stop("持ち主の照合が外れた");
      await guardOf(owner);
      roundDate = ms;
    }
    return result;
  }

  // projects.list と teams.list を読んで、見られる範囲をそろえる。読み切れなければ null
  async function refresh(owner: Owner, deniedTeams: string[] = []): Promise<{ mismatch: Set<string> } | null> {
    // 読み始める前の失効の世代。全ページを読み切った記録は、ここまでの失効を反映している
    const seen = d.generation.read();
    const projectsStartSeq = await nextSeq(d.db);
    const projects = await noteDate(checked(await d.readers.projects(owner), owner), owner);
    const listedSeq = await nextSeq(d.db);
    if (projects.kind !== "ok") return null;
    const teamsStartSeq = await nextSeq(d.db);
    const teams = await noteDate(checked(await d.readers.teams(owner), owner), owner);
    const teamsEndSeq = await nextSeq(d.db);
    const read: ListsRead = {
      projects: projects.items,
      projectsStartSeq,
      listedSeq,
      teams: teams.kind === "ok" ? { ids: teams.items.map((t) => t.id), startSeq: teamsStartSeq, endSeq: teamsEndSeq } : null,
      mismatchSeq: teamsEndSeq,
    };

    const guard = await guardOf(owner);
    const plan = planRevocation(read, await readLocalIndex(guard, read));
    // 認可を失ったチームと、そのプロジェクトの表示を保留する。番号はこの書き込みのときに取る
    for (const teamId of deniedTeams) {
      for (const id of [teamId, ...projects.items.filter((p) => p.teamId === teamId).map((p) => p.id)]) {
        plan.authz = addDenied(plan.authz, id, await nextSeq(d.db));
      }
    }
    const visible = projects.items.filter((p) => plan.authz.allowedProjectIds.includes(p.id));
    const teamIds = read.teams?.ids ?? [...new Set(visible.map((p) => p.teamId))];
    const places: PlacesSnapshot = {
      teams: teamIds.map((id) => ({ id })),
      projects: visible.map((p) => ({ project_id: p.id, team_id: p.teamId, name: p.name })),
    };
    // 場所の一覧は新しい記録に合わせて作ったので、古い記録とは照合しない
    const write = await d.cache.prepareReplace({ ...guard, authz: null }, "places", "places", places, listedSeq);
    // 置き換える場所の一覧の行は、失ったプロジェクトを含んでいても消す写しから外す。先に消すと、同じトランザクションの
    // 置き換えが「読んだときから行が変わった」と外れ、失効をいつまでも反映できない。行の ID は cache-store.ts と同じ作り方
    if (write !== null) {
      const placesId = await tagOf(guard.keys.tagKey, "places", "places");
      plan.deleteSnapshots = plan.deleteSnapshots.filter((id) => id !== placesId);
    }
    const applied = await applyRevocation(guard, plan, { notify: d.notify, places: write, generation: d.generation, seen });
    if (applied === "stale") {
      throw new Stop("別の書き込みと重なった");
    }
    return { mismatch: new Set(plan.authz.mismatchProjectIds) };
  }

  return {
    guardOf,
    checked,
    noteDate,
    refresh,
    roundDate: () => roundDate,
    startRound: () => {
      roundDate = null;
    },
  };
}
type Scope = ReturnType<typeof createScope>;

// 段 1（見られる範囲をそろえ、送れない件を保留へ移す）
function createStage1(d: SyncDeps, { checked, noteDate, refresh }: Scope) {
  const idempotentOf = (operation: string) =>
    (d.ops ?? (OPERATIONS as readonly OperationDef[])).some((op) => op.name === operation && op.idempotencyKey);

  async function hold(item: OutboxItem, reason: "unknown-result" | "transfer-unavailable"): Promise<void> {
    await d.outbox.settle(item, { kind: "hold", reason });
    if (reason === "unknown-result") d.onEvent({ kind: "unknown", answerTag: item.answerTag, operation: item.operation });
  }

  // 同じキーで引けない操作で、送り始めたまま結果の無い件は送り直さない
  function unconfirmable(item: OutboxItem): boolean {
    const cls = operationClassOf(item.operation);
    return item.sendStarted && !idempotentOf(item.operation) && !(cls.class === "queued" && cls.resendableWithoutKey);
  }

  // 受け入れの確定待ちは、受け入れ先のチームの受け入れ待ちの一覧で決める
  return async function stage1(owner: Owner, batch: OutboxItem[]) {
    const accepts = batch.filter((item) => item.transfer !== undefined && !item.sendStarted);
    const unavailable: OutboxItem[] = [];
    const deniedTeams: string[] = [];
    let unverified = false;
    // projects.list を読めない回は、何も移さない
    for (const teamId of new Set(accepts.map((item) => item.transfer!.teamId))) {
      const result = await noteDate(checked(await d.readers.transfers(owner, teamId), owner), owner);
      const mine = accepts.filter((item) => item.transfer!.teamId === teamId);
      if (result.kind === "temporary") unverified = true;
      else if (result.kind === "denied") {
        deniedTeams.push(teamId);
        unavailable.push(...mine);
      } else unavailable.push(...mine.filter((item) => !result.items.some((t) => t.id === item.transfer!.transferId)));
    }
    const refreshed = await refresh(owner, deniedTeams);
    // projects.list を全ページ読み終えるまでは、どの件も保留へ移さない（IW5）
    if (refreshed === null) return null;
    for (const item of batch.filter(unconfirmable)) {
      // 失効の反映が先に保留へ移した件は、その理由のままにする
      const found = await d.outbox.find(item.answerTag);
      if (found !== null && !found.held) await hold(found.item, "unknown-result");
    }
    for (const item of unavailable) await hold(item, "transfer-unavailable");
    if (deniedTeams.length > 0) await refresh(owner);
    return { ...refreshed, unverified };
  };
}

// 読み出しの結果を写しへ置く（段 3〜5 とフロントの読み出しの入口）
function createSnapshots(d: SyncDeps, { guardOf, checked, refresh }: Scope) {
  const overlay = d.overlay ?? overlayQueued;

  // 読み直した値に送る列の件を重ねて書く。読んだ後に送る列が変わっていれば書かない。古い番号か見られない対象で
  // 退けたら old、別の書き込みと重なって書けなければ stale。
  // 重なりは値の古さではない（同じセッションの token の取り直しがログインの行を暗号化し直すだけでも起きる）ので、
  // 送る列と guard を読み直して DENY_RETRY 回まで書き直す。番号の照合は prepareReplace が毎回やり直す（#449）
  async function replace(owner: Owner, snapshot: Snapshot, fetchSeq: number): Promise<"written" | "old" | "stale"> {
    for (let attempt = 0; attempt <= DENY_RETRY; attempt++) {
      const queued = (await d.outbox.readBatch()).items;
      // 取り下げの件の対象は項目の ID なので、会話の ID でも照らす
      const mine = queued.filter(
        (item) => item.kind === "queued" && (item.targetId === snapshot.targetId || conversationIdOf(item) === snapshot.targetId),
      );
      const value = mine.reduce((current, item) => overlay(item, current), snapshot.value);
      const guard = await guardOf(owner);
      const write = await d.cache.prepareReplace(guard, snapshot.kind, snapshot.targetId, value, fetchSeq);
      if (write === null) return "old";
      const tags = queued.map((item) => item.answerTag).sort();
      const result = await commitGuarded(guard, async (tx) => {
        if (mine.length > 0 && (await tx.objectStore("outbox").getAllKeys()).join() !== tags.join()) return false;
        return write(tx);
      });
      if (result === "committed") return "written";
    }
    return "stale";
  }

  // プロジェクトを保留の並びに足す。writes が null を返せば、古い 404 として何も書かずに dropped。保存が別の
  // 書き込みと競合したら、同じセッションのまま writes から作り直す。上限ではメモリの保留と合図に切り替える。
  // 読み直しは呼び出し元が、保留が済んだ後に始める
  async function holdProject(
    owner: Owner,
    projectId: string,
    writes: (guard: Guard) => Promise<((tx: GuardedTx) => Promise<boolean>)[] | null>,
  ): Promise<"held" | "memory" | "dropped" | "session"> {
    for (let attempt = 0; attempt <= DENY_RETRY; attempt++) {
      const guard = await prepareGuard(d.db, owner);
      if (guard === null) return "session";
      const prepared = await writes(guard);
      if (prepared === null) return "dropped";
      const result = await holdDenied(guard, { id: projectId, writes: prepared, notify: d.notify, generation: d.generation });
      if (result !== "stale") return result;
    }
    d.log.warn("保留を保存できないため、メモリの保留に切り替えた", { retries: DENY_RETRY });
    await (d.holdInMemory ?? (() => bumpGeneration(d.generation)))(projectId);
    return "memory";
  }

  // 段 5。アイテムの 404 だけではプロジェクトの失効と決めないので、削除の印と保留を保存してから一覧を読み直す
  const missing = (owner: Owner, target: OkRead["missing"][number], seq: number) =>
    holdProject(owner, target.projectId, async (guard) => {
      const write = await d.cache.prepareGone(guard, target.kind, target.targetId, seq);
      // 保存済みの行より古い 404 は反映しない
      return write === null ? null : [write];
    });

  // 読み出しの結果を写しに置く。退けた応答（古い番号・より新しい削除の印・古い 404）があれば dropped を真にする。
  // 保留に足したプロジェクトがあれば recheck を真にする（呼び出し元が一覧を読み直す）
  async function applyRead(owner: Owner, read: OkRead, fetchSeq: number) {
    let dropped = false;
    let recheck = false;
    for (const snapshot of read.snapshots) if ((await replace(owner, snapshot, fetchSeq)) !== "written") dropped = true;
    for (const target of read.missing) {
      const result = await missing(owner, target, fetchSeq);
      if (result === "session") throw new Stop("持ち主の照合が外れた");
      if (result === "dropped") dropped = true;
      else recheck = true;
    }
    return { dropped, recheck };
  }

  // 段 3・段 4。読めなければ前の写しを残す
  async function reload(owner: Owner, reader: (owner: Owner) => Promise<ScreenRead>): Promise<boolean> {
    const fetchSeq = await nextSeq(d.db);
    const result = checked(await reader(owner), owner);
    if (result.kind !== "ok") return false;
    if ((await applyRead(owner, result, fetchSeq)).recheck) await refresh(owner);
    return true;
  }

  return { replace, holdProject, applyRead, reload };
}
type Snapshots = ReturnType<typeof createSnapshots>;

// フロントの読み出しと書き込みの入口
function createEntrances(d: SyncDeps, { refresh }: Scope, { holdProject, applyRead }: Snapshots): Pick<Sync, "begin" | "apply" | "deny"> {
  // フロントの入口が受けた番号のセッションが、このタブの今のセッションか
  function ownerOf(ticket: ReadTicket): Owner | null {
    const owner = d.owner();
    if (owner === null || owner.userId !== ticket.owner.userId || owner.fingerprint !== ticket.owner.fingerprint) return null;
    return owner;
  }

  // フロントの入口からの読み直し。読み切れなくても保留を続けるだけなので、回を止める理由は外へ出さない
  async function recheck(owner: Owner): Promise<void> {
    try {
      await refresh(owner);
    } catch (error) {
      if (!(error instanceof Stop)) throw error;
      d.log.info("見られる範囲を読み直せなかった", { reason: error.message });
    }
  }

  async function begin(): Promise<ReadTicket | null> {
    const owner = d.owner();
    if (owner === null || (await prepareGuard(d.db, owner, { readAuthz: false })) === null) return null;
    const generation = d.generation.read();
    const fetchSeq = await nextSeq(d.db);
    return { fetchSeq, generation, owner: { userId: owner.userId, fingerprint: owner.fingerprint } };
  }

  async function apply(ticket: ReadTicket, read: OkRead, targets: Target[], show: () => void) {
    const owner = ownerOf(ticket);
    if (owner === null) return "session" as const;
    let applied: Awaited<ReturnType<typeof applyRead>>;
    try {
      applied = await applyRead(owner, read, ticket.fetchSeq);
    } catch (error) {
      if (!(error instanceof Stop)) throw error;
      return (await prepareGuard(d.db, owner, { readAuthz: false })) === null ? ("session" as const) : ("dropped" as const);
    }
    if (applied.recheck) await recheck(owner);
    // 保存の採否と表示の採否をそろえる。退けた応答は judgeVisibility へ進まない
    if (applied.dropped) return "dropped" as const;
    // 判定から表示への反映までを共有ロックの内側で続けて行い、間に失効の書き込みを挟ませない
    return await withAuthzLock("shared", async () => {
      const guard = await prepareGuard(d.db, owner);
      if (guard === null) return "session" as const;
      const current = d.generation.read();
      // 記録に入っていない失効（メモリの保留など）があるか、世代を読めなければ、一覧を読み直すまで出さない
      if (current === null || (guard.authz?.generation ?? 0) < current) return "held" as const;
      const verdicts = targets.map((target) => judgeVisibility(guard.authz, target, ticket.fetchSeq));
      if (verdicts.includes("hold")) return "held" as const;
      if (verdicts.includes("drop")) return "dropped" as const;
      show();
      return "shown" as const;
    });
  }

  async function deny(ticket: ReadTicket, projectId: string) {
    const owner = ownerOf(ticket);
    if (owner === null) return "session" as const;
    const result = await holdProject(owner, projectId, async () => []);
    // 前のセッションで受けた拒否を、今のセッションへ引き継がない
    if (result === "session" || result === "dropped") return "session" as const;
    await recheck(owner);
    return result;
  }

  return { begin, apply, deny };
}

// 段 1〜4 を順に打つ 1 回。1 つのタブだけが錠を取って打つ
function createRounds(d: SyncDeps, scope: Scope, { replace, reload }: Snapshots): Pick<Sync, "runOnce" | "runAfter"> {
  const { guardOf, refresh } = scope;
  const stage1 = createStage1(d, scope);

  function roundOf(owner: Owner, mismatch: Set<string>): Round {
    const round: Round = {
      owner,
      mismatchProjectIds: mismatch,
      // 段 1 で受けた最後の Date から始める。段 2 の応答を受けるたびに送る側が書き換える
      apiNow: scope.roundDate(),
      // 先映しした値を、反映されたかのように出し続けない
      async revert(item) {
        const fetchSeq = await nextSeq(d.db);
        const target = await d.readers.target(owner, item);
        if (target === null || target === "temporary") return null;
        if (target.value !== null) await replace(owner, target, fetchSeq);
        else await d.cache.markGone(await guardOf(owner), target.kind, target.targetId, fetchSeq);
        return target.value;
      },
      async reconfirm() {
        const refreshed = await refresh(owner);
        if (refreshed !== null) round.mismatchProjectIds = refreshed.mismatch;
      },
      onAuth: d.onAuth,
      report: d.onEvent,
    };
    return round;
  }

  async function run(owner: Owner): Promise<RoundReport> {
    let sent: "done" | "stopped" | "skipped" = "skipped";
    let reloadFailedAt: number | null = null;
    let stage = 1;
    try {
      scope.startRound();
      // この回の対象は段 1 の初めに決める。後から足された件は次の回に回す
      const batch = (await d.outbox.readBatch()).items;
      const first = await stage1(owner, batch);
      if (first === null) {
        d.log.warn("一覧を読めないため、回を終えた", { stage });
        return { kind: "failed", sent, reloadFailedAt: d.wallNow() };
      }
      stage = 2;
      const waiting = await d.wait.read();
      if (!first.unverified && (waiting === null || d.wallNow() >= waiting.retryUntil)) {
        sent = await d.sender.sendQueue(roundOf(owner, first.mismatch), batch);
      }
      for (const [number, reader] of [
        [3, d.readers.screen],
        [4, d.readers.lists],
      ] as const) {
        stage = number;
        if (!(await reload(owner, reader))) reloadFailedAt = d.wallNow();
      }
      d.log.info("そろえ方の回を終えた", { count: batch.length, sent, reloaded: reloadFailedAt === null });
      return { kind: "done", sent, reloadFailedAt };
    } catch (error) {
      if (!(error instanceof Stop)) throw error;
      d.log.info("そろえ方の回を止めた", { stage, reason: error.message });
      return { kind: "stopped", sent, reloadFailedAt };
    }
  }

  // 錠を取った後に通す
  async function locked(): Promise<RoundReport> {
    const owner = d.owner();
    if (owner === null) return { kind: "no-owner" };
    if (owner.flagged()) return { kind: "flagged" };
    if (await dropUnreadableAuthz(d.db, owner)) {
      d.log.warn("見られる対象の記録を読めないため、記録と写しを消した");
      d.notify();
    }
    if (!d.connectivity.online()) return { kind: "offline" };
    if ((await prepareGuard(d.db, owner)) === null) return { kind: "no-owner" };
    try {
      return await run(owner);
    } finally {
      d.onRound?.();
    }
  }

  const runOnce = (): Promise<RoundReport> =>
    navigator.locks.request(SYNC_LOCK, { ifAvailable: true }, async (lock): Promise<RoundReport> => (lock === null ? { kind: "busy" } : locked()));

  let waiting: Promise<RoundReport> | null = null;
  const runAfter = (): Promise<RoundReport> => {
    waiting ??= navigator.locks.request(SYNC_LOCK, async (): Promise<RoundReport> => {
      // ここから先に足した件はこの回に入らないことがあるので、次に呼ばれたら新しく待つ
      waiting = null;
      return locked();
    });
    return waiting;
  };

  return { runOnce, runAfter };
}

export function createSync(d: SyncDeps): Sync {
  const scope = createScope(d);
  const snapshots = createSnapshots(d, scope);
  const { runOnce, runAfter } = createRounds(d, scope, snapshots);

  let running: Promise<void> = Promise.resolve();
  const tick = () => {
    const next = runOnce().then(
      () => {},
      (error: unknown) => d.log.warn("そろえ方の回が失敗した", { error: error instanceof Error ? error.name : "unknown" }),
    );
    running = Promise.all([running, next]).then(() => {});
  };

  return {
    runOnce,
    runAfter,
    ...createEntrances(d, scope, snapshots),
    idle: () => running,
    start() {
      const visible = () => {
        if (d.document.visibilityState === "visible") tick();
      };
      const unsubscribe = d.connectivity.subscribe(() => {
        if (d.connectivity.online()) tick();
      });
      d.document.addEventListener("visibilitychange", visible);
      const timer = d.timers.setInterval(tick, RELOAD_INTERVAL_MS);
      tick();
      return () => {
        unsubscribe();
        d.document.removeEventListener("visibilitychange", visible);
        d.timers.clearInterval(timer);
      };
    },
  };
}
