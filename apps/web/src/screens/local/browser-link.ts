import type { BrowserRequest, ConnectionAnswer } from "@nd-factory/contracts/browser-extension";
import type { BrowserEndReason } from "@nd-factory/contracts/rows/local/browser-connections";
import { BROWSER_EVENT_CHANNEL, BROWSER_IN_USE_MS, BROWSER_RESUME_MS, isBrowserOperation } from "@nd-factory/core/browser-relay";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { useSyncExternalStore } from "react";
import { askPublicKey, askSignature, talkToExtension, thisOs } from "../../app/browser-extension.ts";
import type { ListRow, OneItem, RouteClient, ScreenIo } from "../../app/operations.ts";
import { holdLock, holdSwitch, READING_LOCK } from "../../ui/draft.ts";
import { startEvery } from "../shared/poll.ts";
import { announceWritten } from "../shared/stale-reads.ts";
import { classifyDirect } from "../shared/write.ts";
import type { RelayWorkerInput, RelayWorkerOutput } from "./browser-relay.worker.ts";

// 手元の Chrome への接続（docs/nd-factory/detail/browser-card.md）を、フロントのページに 1 つだけ持つ。
// 中継の端の Worker と拡張機能の間で頼みと答えを運び、操作してよいかは決めない。ほかの会話へ移っても続け、ページを閉じるか読み直すと切れる。
// 中継だけが途切れたら、拡張機能の接続を保ったまま、新しいチケットでつなぎ直す。
// 1 回許した Chrome では、AI の頼みと途切れた接続に、本人が押すのを待たずにつなぐ（connectAutomatically）。
// 命令・URL・ページの中身・チケット・署名は、ログにも端末にも残さない

/** 接続を持てるページのルート。会話（R17）と、接続専用のページ（R29） */
export type ConnectionRoute = "R17" | "R29";
type Client = RouteClient<"R17"> | RouteClient<"R29">;
type ConnectionOp = Extract<Parameters<RouteClient<"R17">["call"]>[0], Parameters<RouteClient<"R29">["call"]>[0]>;
export type BrowserConnection = ListRow<"browser_connections.list">;
type Opened = OneItem<"browser_connections.open">;
type Disconnected = Extract<ConnectionAnswer, { type: "nd-extension:disconnected" }>["reason"];

export type BrowserLink = {
  readonly session_id: BrowserConnection["session_id"];
  readonly connection_id: BrowserConnection["connection_id"];
  /** 拡張機能が範囲を知らせるまでは null */
  readonly scope: { readonly origins: readonly string[]; readonly tabs: number } | null;
  /** 本人が押さずにつないだか */
  readonly isAutomatic: boolean;
};

/** つないでいる間、操作が無くても期限（15 分）を延ばす間隔。1 回か 2 回の失敗では切れない */
const EXTEND_EVERY_MS = 5 * 60_000;
/** 途切れてから、つなぎ直しを試すまでの間隔。最後の値を繰り返す。初めの 1 回も、API が切れた理由を書く間を空ける */
const RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;
/** 中継の 1 本の上限（2 時間）の前に、操作の合間でつなぎ替え始める時 */
const SWAP_AFTER_MS = 110 * 60_000;
/** つなぎ替えられなかったときに、もう一度試すまでの間 */
const SWAP_AGAIN_MS = 60_000;
/** 終わらせる知らせを受けた nd ランタイムが中継を切るのを待つ長さ */
const LEAVE_MS = 1_000;
/** 間を空けて試せば通り得る断り方。null は、通信の失敗か、結果の分からない応答 */
const RETRYABLE: ReadonlySet<string | null> = new Set([null, "no_answer", "containers_unavailable", "browser_challenge_used"]);

/** 接続を持つか、自動でつなごうとしているページが 1 つだけ持つロック。拡張機能が相手にする接続は同時に 1 つなので、同じ Chrome のページどうしで取り合わない */
const LINK_LOCK = "nd-browser-link";
/** 自動でつなげなかったときに、もう一度試すまでの間 */
const AUTOMATIC_AGAIN_MS = 15_000;

/** 本人が終わらせた切れ方。同じセッションの次の頼みには、本人が押すまでつながない */
export const STOPPED_REASONS: ReadonlySet<BrowserEndReason | null> = new Set(["refused", "page", "icon", "banner"]);
/** 途切れただけの切れ方。つないでいた Chrome が、押さずにつなぎ直せる */
export const RESUMABLE_REASONS: ReadonlySet<BrowserEndReason | null> = new Set(["lost", "unreachable"]);

/** つなぐ先の接続 */
export type ConnectionPlace = Pick<BrowserConnection, "machine_id" | "session_id" | "connection_id">;
type EndReason = Extract<BrowserEndReason, Disconnected | "lost">;
type Live = { link: BrowserLink; tell(origins: readonly string[]): void; end(reason: EndReason): void };
let live: Live | null = null;
/** このページで切れた接続と、その理由。API の一覧に理由が載る前から、終わりにしたのか途中で切れたのかを見分ける */
export type BrowserEnd = ConnectionPlace & {
  readonly reason: EndReason;
  /** 途切れをまたげる nd ランタイムと、一度でもつながったか */
  readonly wasLinked: boolean;
};
let lastEnd: BrowserEnd | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
function show(next: Live | null): void {
  live = next;
  for (const listener of [...listeners]) listener();
}
const update = (of: Live, change: Partial<BrowserLink>): void => {
  of.link = { ...of.link, ...change };
  if (live === of) show(of);
};

/** このページが持つ接続。無ければ null */
export const useBrowserLink = (): BrowserLink | null => useSyncExternalStore(subscribe, () => live?.link ?? null);

/** このページで最後に切れた接続。無ければ null */
export const useLastEnd = (): BrowserEnd | null => useSyncExternalStore(subscribe, () => lastEnd);

/** 切る。確認は挟まない */
export const disconnectBrowser = (reason: Disconnected): void => live?.end(reason);

/** つないだ後に AI の頼みに増えたオリジンを、帯に出すために拡張機能へ知らせる。開けるサイトは変わらない */
export function followRequest({ connection_id, origins }: BrowserConnection): void {
  if (live?.link.connection_id === connection_id && live.link.scope !== null) live.tell(origins);
}

/** 読む・書くを 1 件呼び、確定した結果を返す。断られたら ConnectError を投げる */
async function call<T>(client: Client, name: ConnectionOp, item: object): Promise<T> {
  // name は両方のルートにある操作に絞ってある。ルートごとの型の違うクライアントは、そのままでは呼べない
  const reply = await (client as RouteClient<"R17">).call(name, [item as never]);
  const verdict = reply.kind === "aborted" ? null : classifyDirect(reply, false);
  if (verdict?.kind === "confirmed") return verdict.item as T;
  // 429 は、間を空ければ通る
  throw new ConnectError(verdict?.kind === "rejected" && verdict.status !== 429 ? verdict.reason : null);
}

/** つなげなかった。reason は、拡張機能が答えない（no_answer）か、API が断った理由。ほかの失敗は null */
export class ConnectError extends Error {
  override name = "ConnectError";
  readonly reason: string | null;
  constructor(reason: string | null) {
    super("Chrome につなげない");
    this.reason = reason;
  }
}
const answered = async (asking: Promise<string | null>): Promise<string> => {
  const value = await asking;
  if (value === null) throw new ConnectError("no_answer");
  return value;
};

/** この Chrome の公開鍵と、その登録の ID。登録が無ければ undefined */
async function findOwn(client: Client): Promise<{ public_key: string; registered: ListRow<"local_browsers.list">["local_browser_id"] | undefined }> {
  const public_key = await answered(askPublicKey());
  const { items } = await call<{ items: readonly ListRow<"local_browsers.list">[] }>(client, "local_browsers.list", {});
  return { public_key, registered: items.find((browser) => browser.public_key === public_key)?.local_browser_id };
}

/** この Chrome の登録の ID。登録が無ければ、`nameOf` の名前で登録する */
export async function ownBrowser(client: Client, io: ScreenIo, nameOf: (os: string) => string): Promise<string> {
  const { public_key, registered } = await findOwn(client);
  if (registered !== undefined) return registered;
  const { os, name } = thisOs();
  const { item } = await call<{ item: ListRow<"local_browsers.list"> }>(client, "local_browsers.create", { name: nameOf(name), os, public_key, idempotency_key: newIdempotencyKey(io.clock) });
  return item.local_browser_id;
}

/** セッションの接続。新しい順 */
const connectionsOf = async (client: Client, { machine_id, session_id }: ConnectionPlace): Promise<readonly BrowserConnection[]> => (await call<{ items: readonly BrowserConnection[] }>(client, "browser_connections.list", { machine_id, session_id })).items;

/** 1 回だけの値と、それへの署名。値はつなぐたびに替わるので、一覧から読み直す */
async function signed(client: Client, place: ConnectionPlace): Promise<Proof> {
  const challenge = (await connectionsOf(client, place)).find((one) => one.connection_id === place.connection_id)?.challenge;
  if (challenge === undefined) throw new ConnectError(null);
  return await sign(place, challenge);
}
type Proof = { challenge: string; signature: string };
const sign = async ({ connection_id }: ConnectionPlace, challenge: string): Promise<Proof> => ({ challenge, signature: await answered(askSignature(connection_id, challenge)) });

/** API でつなぎ、このページの接続にする */
async function open(client: Client, place: ConnectionPlace, local_browser_id: string, proof: Proof, how: { isAutomatic: boolean; resume?: true }): Promise<void> {
  const resume = how.resume === true ? { resume: true } : {};
  const { item } = await call<{ item: Opened }>(client, "browser_connections.open", { ...place, local_browser_id, ...proof, ...resume });
  // 途切れたら、同じ Chrome のまま、新しいチケットを受ける。登録はし直さない
  const reopen = async (): Promise<Opened> => (await call<{ item: Opened }>(client, "browser_connections.open", { ...place, local_browser_id, ...(await signed(client, place)), resume: true })).item;
  start(client, place, item, reopen, how.isAutomatic);
  announceWritten("browser_connections.open");
}

let turn: Promise<unknown> = Promise.resolve();
/** つなぐ処理を 1 つずつ行う。本人が押したのと自動とが重なっても、同じ接続を 2 回開かない */
function inTurn<T>(run: () => Promise<T>): Promise<T> {
  const next = turn.then(run);
  turn = next.catch(() => undefined);
  return next;
}

/** 本人が押したときに、この Chrome とつなぐ。つなぎ終えるのは、拡張機能が範囲を知らせたとき（scope）。つなげなければ ConnectError を投げる */
export function connectBrowser(client: Client, io: ScreenIo, { machine_id, session_id, connection_id }: ConnectionPlace, nameOf: (os: string) => string): Promise<void> {
  const place = { machine_id, session_id, connection_id };
  return inTurn(async () => {
    // 押したときに、もう自動でつながり始めていた
    if (live?.link.connection_id === connection_id) return;
    notBefore.delete(connection_id);
    const local_browser_id = await ownBrowser(client, io, nameOf);
    const proof = await signed(client, place);
    // 拡張機能が相手にする接続は、同時に 1 つだけ。前のセッションは、本人が「切断」を押したことにしない
    live?.end("busy");
    await open(client, place, local_browser_id, proof, { isAutomatic: false });
  });
}

// ---- 本人が押すのを待たずにつなぐ ----

/** 自動でつなげなかった接続を、次に試してよい時刻。待っても通らないものは Infinity */
const notBefore = new Map<string, number>();
const automatic = new Map<string, Promise<boolean>>();

/** 押さずにつないでよい、新しい頼みか、途切れた接続。無ければ null。`rows` は新しい順、`end` はこのページで最後に切れた接続 */
export function automaticOf([latest, before]: readonly BrowserConnection[], end: BrowserEnd | null): BrowserConnection | null {
  // このページで終わらせた理由は、API の一覧に載る前から分かる。載る前の一覧は、途切れたと返すことがある
  const reasonOf = (row: BrowserConnection) => (end?.connection_id === row.connection_id && (row.end_reason === null || RESUMABLE_REASONS.has(row.end_reason)) ? end.reason : row.end_reason);
  if (latest === undefined) return null;
  if (latest.state === "requested") return reasonOf(latest) !== null || (before !== undefined && STOPPED_REASONS.has(reasonOf(before))) ? null : latest;
  return latest.state === "closed" && RESUMABLE_REASONS.has(reasonOf(latest)) ? latest : null;
}

/**
 * 「すべてのサイト」を許し済みで、登録済みの Chrome なら、`wanted` に押さずにつなぐ。本人が押さないとつながらないと分かれば false。
 * 同じ Chrome のページどうしはロックで、ほかの PC とは 1 回だけの値で、先に取った 1 つだけがつなぐ
 */
export function connectAutomatically(client: Client, io: ScreenIo, wanted: BrowserConnection): Promise<boolean> {
  const { machine_id, session_id, connection_id } = wanted;
  const running = automatic.get(connection_id);
  if (running !== undefined) return running;
  if ((notBefore.get(connection_id) ?? 0) > io.clock.epochMs()) return Promise.resolve(false);
  const place = { machine_id, session_id, connection_id };
  const attempt = async (): Promise<boolean> => {
    const { registered } = await findOwn(client);
    if (registered === undefined) throw new ConnectError(null);
    const row = automaticOf(await connectionsOf(client, place), lastEnd);
    // 待つ間に、ほかのページがつないだか、終わった。次の読み直しが今の状態を出す
    if (row?.connection_id !== connection_id) return true;
    // 途切れた接続をつなぎ直すのは、つないでいた Chrome だけ
    if (row.state === "closed" && row.local_browser_id !== registered) return false;
    await open(client, place, registered, await sign(place, row.challenge), { isAutomatic: true, ...(row.state === "closed" ? { resume: true } : {}) });
    return true;
  };
  const trying = inTurn(() =>
    navigator.locks.request(LINK_LOCK, { ifAvailable: true }, async (lock) => {
      // この Chrome は、ほかのページか、ほかのセッションが使っている。頼みは本人が切り替えられるよう、カードで出す
      if (lock === null) return wanted.state === "closed";
      try {
        return await attempt();
      } catch (error) {
        const reason = error instanceof ConnectError ? error.reason : null;
        notBefore.set(connection_id, RETRYABLE.has(reason) ? io.clock.epochMs() + AUTOMATIC_AGAIN_MS : Infinity);
        if (reason !== "browser_challenge_used") return false;
        // ほかの PC が先につないだ。カードを出さずに、今の状態を読み直す
        announceWritten("browser_connections.open");
        return true;
      }
    }),
  ).finally(() => automatic.delete(connection_id));
  automatic.set(connection_id, trying);
  return trying;
}

/** 中継の 1 本のつなぎ直しとつなぎ替え */
type Resuming = {
  /** 続きを運べる相手と、今つながっているか */
  isLinked(): boolean;
  /** 続きを運べる相手とつながった */
  linked(): void;
  /** 中継が途切れた */
  lost(): void;
  /** 答えを待っている命令が無くなった */
  rested(): void;
  stop(): void;
};
type ResumeUse = {
  /** 新しいチケットを受けて、Worker に渡す */
  readonly relink: () => Promise<void>;
  /** 答えを待っている命令があるか */
  readonly isBusy: () => boolean;
  /** 途切れてもつなぎ直してよいか */
  readonly canResume: () => boolean;
  /** つなぎ直せないと決まった */
  readonly giveUp: () => void;
};

/** いつつなぎ直すかを決める。途切れたら間隔を空けて試し、BROWSER_RESUME_MS のうちに戻らないか、断られたら諦める。上限の前には、途切れていなくてもつなぎ替える */
function createResuming({ relink, isBusy, canResume, giveUp }: ResumeUse): Resuming {
  let hasPeer = false;
  let isRelinking = false;
  let isStopped = false;
  let tries = 0;
  /** 途切れている間だけ動く、諦める時計 */
  let deadline: number | undefined;
  let retry: number | undefined;
  let swap: number | undefined;
  let isSwapDue = false;

  const swapIn = (ms: number): void => {
    window.clearTimeout(swap);
    isSwapDue = false;
    swap = window.setTimeout(() => {
      isSwapDue = true;
      swapIfRested();
    }, ms);
  };
  const swapIfRested = (): void => {
    if (isSwapDue && deadline === undefined && !isBusy()) void attempt();
  };
  const retryLater = (): void => {
    window.clearTimeout(retry);
    retry = window.setTimeout(() => void attempt(), RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]);
    tries += 1;
  };
  const attempt = async (): Promise<void> => {
    if (isRelinking) return;
    isRelinking = true;
    isSwapDue = false;
    const failure = await relink().then(
      () => undefined,
      (error: unknown) => ({ reason: error instanceof ConnectError ? error.reason : null }),
    );
    isRelinking = false;
    if (isStopped) return;
    swapIn(failure === undefined ? SWAP_AFTER_MS : SWAP_AGAIN_MS);
    // つなぎ替えだけの失敗なら、今の 1 本を使い続ける
    if (failure === undefined || deadline === undefined) return;
    if (RETRYABLE.has(failure.reason)) retryLater();
    else giveUp();
  };
  const recovered = (): void => {
    window.clearTimeout(deadline);
    window.clearTimeout(retry);
    deadline = undefined;
    tries = 0;
  };
  return {
    isLinked: () => hasPeer && deadline === undefined,
    linked() {
      if (!hasPeer) swapIn(SWAP_AFTER_MS);
      hasPeer = true;
      recovered();
    },
    lost() {
      if (!hasPeer || !canResume()) return giveUp();
      deadline ??= window.setTimeout(giveUp, BROWSER_RESUME_MS);
      if (!isRelinking) retryLater();
    },
    rested: swapIfRested,
    stop() {
      isStopped = true;
      recovered();
      window.clearTimeout(swap);
    },
  };
}

function start(client: Client, place: ConnectionPlace, opened: Opened, reopen: () => Promise<Opened>, isAutomatic: boolean): void {
  const { session_id, connection_id } = place;
  const worker = new Worker(new URL("./browser-relay.worker.ts", import.meta.url), { type: "module" });
  const toRelay = (message: RelayWorkerInput) => worker.postMessage(message);
  /** 範囲が決まる前に届いた頼み。先に渡すと拡張機能が断り、コンテナの中の口は、本人が許す前につながったと知らせる */
  const early: { channel: number; request: BrowserRequest }[] = [];
  /** 拡張機能へ渡し、答えを待っている命令の番号 */
  const waiting = new Set<number>();
  /** 操作が続いている間だけ持つ、新しい版への切り替えを待たせる印。読み直すと接続が切れる */
  let inUse: { readonly release: () => void; timer: number } | null = null;
  const rest = () => {
    if (inUse === null) return;
    window.clearTimeout(inUse.timer);
    inUse.release();
    inUse = null;
  };
  const operated = () => {
    inUse ??= { release: holdSwitch(READING_LOCK), timer: 0 };
    window.clearTimeout(inUse.timer);
    inUse.timer = window.setTimeout(rest, BROWSER_IN_USE_MS);
  };

  const releaseLink = holdLock(LINK_LOCK, "exclusive");
  /** 拡張機能へ知らせたオリジン */
  const told = new Set<string>();
  let wasLinked = false;
  /** 終わらせた理由。つなぎ直しを頼んでいる間に終わらせたら、開いた接続も同じ理由で切る */
  let closingReason: Disconnected | null = null;
  const extend = async () => {
    try {
      await call(client, "browser_connections.extend", place);
    } catch (error) {
      // 通信の失敗なら、次の回にもう一度延ばす
      if (!(error instanceof ConnectError) || error.reason === null || live !== mine) return;
      // もう切れている。途切れただけかは、つなぎ直すときに API が決める。ほかは、フィーチャートグルが Off になったなど
      if (error.reason === "browser_connection_closed") resuming.lost();
      else mine.end("lost");
    }
  };
  const stopExtending = startEvery(() => void extend(), EXTEND_EVERY_MS);
  const relay = ({ relay_url, ticket }: Opened) => toRelay({ type: "relay", relayUrl: relay_url, ticket });
  const resuming = createResuming({
    relink: async () => {
      const next = await reopen();
      // 待つ間に終わらせていたら、開いた接続を残さない
      if (live !== mine) return void (await call(client, "browser_connections.close", { ...place, reason: closingReason ?? "failed" }).catch(() => undefined));
      relay(next);
    },
    isBusy: () => waiting.size > 0,
    canResume: () => mine.link.scope !== null,
    giveUp: () => mine.end("lost"),
  });
  const pass = ({ channel, request }: { channel: number; request: BrowserRequest }) => {
    waiting.add(channel);
    extension.send({ type: "nd-extension:command", channel, request });
    if (isBrowserOperation(request)) operated();
  };
  const extension = talkToExtension(connection_id, (answer) => {
    switch (answer.type) {
      case "nd-extension:scope":
        update(mine, { scope: { origins: answer.origins, tabs: answer.tab_count } });
        return early.splice(0).forEach(pass);
      case "nd-extension:reply":
        toRelay({ type: "send", channel: answer.channel, body: answer.reply });
        waiting.delete(answer.channel);
        return resuming.rested();
      case "nd-extension:event":
        return toRelay({ type: "send", channel: BROWSER_EVENT_CHANNEL, body: answer.event });
      case "nd-extension:disconnected":
        return mine.end(answer.reason);
    }
  });
  const mine: Live = {
    link: { session_id, connection_id, scope: null, isAutomatic },
    tell(origins) {
      const added = origins.filter((origin) => !told.has(origin));
      if (added.length === 0) return;
      for (const origin of added) told.add(origin);
      extension.send({ type: "nd-extension:connect", origins: added });
    },
    end(reason) {
      if (live !== mine) return;
      const isLinked = resuming.isLinked();
      resuming.stop();
      stopExtending();
      closingReason = reason === "lost" ? null : reason;
      extension.send({ type: "nd-extension:disconnect" });
      extension.stop();
      rest();
      lastEnd = { ...place, reason, wasLinked };
      // 続きを運べる相手と一度もつながらずに切れた。自動で繰り返すと、つながっては切れ続ける
      if (reason === "lost" && !wasLinked) notBefore.set(connection_id, Infinity);
      show(null);
      if (!isLinked) return leave(reason);
      // 中継を切るだけだと、nd ランタイムは途切れたと見て、つなぎ直しを待つ。終わらせたと知らせ、相手が切るのを待ってから切る
      const timer = window.setTimeout(() => leave(reason), LEAVE_MS);
      worker.onmessage = ({ data }: MessageEvent<RelayWorkerOutput>) => {
        if (data.type !== "closed") return;
        window.clearTimeout(timer);
        leave(reason);
      };
      toRelay({ type: "end" });
    },
  };
  const leave = (reason: EndReason): void => {
    worker.terminate();
    // 中継が切れただけなら、API が自分で lost と記録する。ここで理由を書くと、途切れただけと分からず、つなぎ直せなくなる
    const closing = reason === "lost" ? Promise.resolve() : call(client, "browser_connections.close", { ...place, reason });
    // 知らせが届かなくても、中継が切れたことを API が次のハートビートで片付ける
    void closing.catch(() => undefined).then(() => {
      // API に終わりが載るまで持つ。先に放すと、ほかのページが途切れただけと見てつなぎ直す
      releaseLink();
      announceWritten("browser_connections.close");
    });
  };
  worker.onmessage = ({ data }: MessageEvent<RelayWorkerOutput>) => {
    if (data.type === "linked") {
      wasLinked = true;
      return resuming.linked();
    }
    if (data.type === "closed") return resuming.lost();
    // nd ランタイムかコンテナの中の口が替わり、続きを運べない
    if (data.type === "replaced") return mine.end("lost");
    const { channel, request } = data;
    if (request.op === "finish") return mine.end("finished");
    if (mine.link.scope === null) early.push({ channel, request });
    else pass({ channel, request });
  };
  worker.onerror = () => mine.end("failed");
  show(mine);
  relay(opened);
  // 頼まれたオリジンが無くても、つなぐために送る
  for (const origin of opened.origins) told.add(origin);
  extension.send({ type: "nd-extension:connect", origins: [...opened.origins] });
}
