import type { BrowserRequest, ConnectionAnswer } from "@nd-factory/contracts/browser-extension";
import type { BrowserEndReason } from "@nd-factory/contracts/rows/local/browser-connections";
import { BROWSER_EVENT_CHANNEL, BROWSER_IN_USE_MS, BROWSER_RESUME_MS, isBrowserOperation } from "@nd-factory/core/browser-relay";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { useMemo, useSyncExternalStore } from "react";
import { askAllowed, askPublicKey, askSignature, talkToExtension, thisOs } from "../../app/browser-extension.ts";
import type { ListRow, OneItem, RouteClient, ScreenIo } from "../../app/operations.ts";
import { holdLock, holdSwitch, READING_LOCK } from "../../ui/draft.ts";
import { startEvery } from "../shared/poll.ts";
import { announceWritten } from "../shared/stale-reads.ts";
import { classifyDirect } from "../shared/write-send.ts";
import type { RelayWorkerInput, RelayWorkerOutput } from "./browser-relay.worker.ts";

// 手元の Chrome への接続（docs/nd-factory/detail/browser-card.md）を、フロントのページに 1 つだけ持つ。
// 中継の端の Worker と拡張機能の間で頼みと答えを運び、操作してよいかは決めない。ほかの会話へ移っても続け、ページを閉じるか読み直すと切れる。
// 中継だけが途切れたら、拡張機能の接続を保ったまま、新しいチケットでつなぎ直す。
// 1 回許した Chrome では、AI の頼みと途切れた接続に、本人が押すのを待たずにつなぐ（connectAutomatically）。
// 本人の「切断」は、API に届くまで端末に控えて送り直す（sendStops）。
// 命令・URL・ページの中身・チケット・署名は、ログにも端末にも残さない

/** 接続を持てるページのルート。会話（R17）と、接続専用のページ（R29） */
export type ConnectionRoute = "R17" | "R29";
type Client = RouteClient<"R17"> | RouteClient<"R29">;
type OpOf<R extends ConnectionRoute> = Parameters<RouteClient<R>["call"]>[0];
type ConnectionOp = Extract<OpOf<"R17">, OpOf<"R29">>;
export type BrowserConnection = ListRow<"browser_connections.list">;
export type LocalBrowser = ListRow<"local_browsers.list">;
type Opened = OneItem<"browser_connections.open">;
type Disconnected = Extract<ConnectionAnswer, { type: "nd-extension:disconnected" }>["reason"];

export type BrowserLink = {
  readonly session_id: BrowserConnection["session_id"];
  readonly connection_id: BrowserConnection["connection_id"];
  /** 拡張機能が範囲を知らせるまでは null */
  readonly scope: { readonly origins: readonly string[]; readonly tabs: number } | null;
  /** 頼まれたオリジンのうち、上限で切られて拡張機能へ知らせていない残りの数。無いか、数が届いていなければ undefined */
  readonly originsRemaining?: number | undefined;
  /** 本人が押さずにつないだか */
  readonly isAutomatic: boolean;
  /** 開発者モードの接続か。延ばすたびに API が判定し直す */
  readonly isDeveloper: boolean;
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

/** 送り終えていない「切断」を置く、端末の localStorage のキー。ID と理由だけで秘密を含まないので平文で置き、サインアウトでも消さない */
const STOPS_KEY = "nd-browser-stops";
/** 控える数。古いものから捨てる */
const STOPS_KEPT = 20;
/** 「切断」を送る間と、本人が押してつなぐ間に持つロック。遅れて届いた「切断」で、つなぎ直した接続を切らない */
const STOP_LOCK = "nd-browser-stop";

/** つなぐ先の接続 */
export type ConnectionPlace = Pick<BrowserConnection, "machine_id" | "session_id" | "connection_id">;
type EndReason = Extract<BrowserEndReason, Disconnected | "lost">;
type Live = { link: BrowserLink; tell(connection: Pick<BrowserConnection, "origins" | "origins_remaining">): void; end(reason: EndReason): void };
let live: Live | null = null;
/** このページで切れた接続と、その理由。API の一覧に理由が載る前から、終わりにしたのか途中で切れたのかを見分ける */
export type BrowserEnd = ConnectionPlace & {
  readonly reason: EndReason;
  /** 途切れをまたげる nd ランタイムと、一度でもつながったか */
  readonly wasLinked: boolean;
  /** 開発者モードで Chrome を操作できたか */
  readonly wasDeveloper: boolean;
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

// ---- 送り終えていない「切断」 ----

/** 本人が終わらせたのに、API に届いたと分かっていない接続。local_browser_id は、つないでいた Chrome */
export type BrowserStop = ConnectionPlace & { readonly reason: Disconnected; readonly local_browser_id: string };

/** 端末に保存できないときの、ページを開いている間の控え */
let unsaved: string | null = null;
function stopsText(): string {
  try {
    return unsaved ?? window.localStorage.getItem(STOPS_KEY) ?? "[]";
  } catch {
    return "[]";
  }
}
const isStop = (value: unknown): value is BrowserStop => {
  const stop = value as Partial<Record<keyof BrowserStop, unknown>> | null;
  return typeof stop?.machine_id === "string" && typeof stop.session_id === "string" && typeof stop.connection_id === "string" && typeof stop.local_browser_id === "string" && STOPPED_REASONS.has(stop.reason as BrowserEndReason);
};
function stopsIn(text: string): readonly BrowserStop[] {
  try {
    const kept: unknown = JSON.parse(text);
    return Array.isArray(kept) ? kept.filter(isStop) : [];
  } catch {
    return [];
  }
}
const keptStops = (): readonly BrowserStop[] => stopsIn(stopsText());

/** その接続の控えを `stop` に替える。null なら消す */
function keepStop(connection_id: string, stop: BrowserStop | null): void {
  const text = JSON.stringify([...keptStops().filter((one) => one.connection_id !== connection_id), ...(stop === null ? [] : [stop])].slice(-STOPS_KEPT));
  refusedStops.delete(connection_id);
  try {
    window.localStorage.setItem(STOPS_KEY, text);
    unsaved = null;
  } catch {
    unsaved = text;
  }
  for (const listener of [...listeners]) listener();
}

/** 送り終えていない「切断」。同じ Chrome のほかのページが控えたものも入る */
export function useBrowserStops(): readonly BrowserStop[] {
  const text = useSyncExternalStore(subscribe, stopsText);
  return useMemo(() => stopsIn(text), [text]);
}

/** API が断った「切断」。このページでは送り直さない。控えは残し、自動ではつながない */
const refusedStops = new Set<string>();

/** 控えた「切断」を 1 つ送り、届いたら控えを消す。`isResent` は、押したすぐ後でない送り直しか */
const sendStop = (client: Client, { local_browser_id, ...stop }: BrowserStop, isResent: boolean): Promise<void> =>
  navigator.locks.request(STOP_LOCK, async () => {
    // 待つ間に、ほかのページが送り終えたか、本人がつなぎ直した
    if (!keptStops().some((one) => one.connection_id === stop.connection_id)) return;
    try {
      const row = isResent ? (await connectionsOf(client, stop)).find((one) => one.connection_id === stop.connection_id) : undefined;
      // 押した後に、ほかの PC でつなぎ直していたら、そちらは切らない
      const isTaken = row?.state === "open" && row.local_browser_id !== local_browser_id;
      if (!isTaken) await call(client, "browser_connections.close", stop);
      keepStop(stop.connection_id, null);
    } catch (error) {
      if (error instanceof ConnectError && error.reason !== null) refusedStops.add(stop.connection_id);
    }
  });

let resend: number | undefined;
let resends = 0;
/** 控えた「切断」が残っていれば、間を空けて送り直す */
function resendLater(client: Client): void {
  window.clearTimeout(resend);
  if (keptStops().every((stop) => refusedStops.has(stop.connection_id))) {
    resends = 0;
    return;
  }
  resend = window.setTimeout(() => void sendStops(client), RETRY_MS[Math.min(resends, RETRY_MS.length - 1)]);
  resends += 1;
}

/** 控えた「切断」をすべて送る。通信の失敗なら、届くまで送り直す */
export async function sendStops(client: Client): Promise<void> {
  for (const stop of keptStops()) if (!refusedStops.has(stop.connection_id)) await sendStop(client, stop, true);
  resendLater(client);
}

/** 切る。確認は挟まない */
export const disconnectBrowser = (reason: Disconnected): void => live?.end(reason);

/** つないだ後に AI の頼みに増えたオリジンを、帯に出すために拡張機能へ知らせる。開けるサイトは変わらない */
export function followRequest(connection: BrowserConnection): void {
  if (live?.link.connection_id === connection.connection_id && live.link.scope !== null) live.tell(connection);
}

/** 読む・書くを 1 件呼び、確定した結果を返す。断られたら ConnectError を投げる */
function call<T>(client: Client, name: ConnectionOp, item: object): Promise<T>;
function call<T>(client: RouteClient<"R29">, name: OpOf<"R29">, item: object): Promise<T>;
async function call<T>(client: Client, name: string, item: object): Promise<T> {
  // name は、どちらのルートか分からなければ両方にある操作に、R29 なら R29 の操作に絞ってある。ルートごとの型の違うクライアントは、そのままでは呼べない
  const reply = await (client as RouteClient<"R17">).call(name as ConnectionOp, [item as never]);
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
async function findOwn(client: Client): Promise<{ public_key: string; registered: LocalBrowser["local_browser_id"] | undefined; browsers: readonly LocalBrowser[] }> {
  const public_key = await answered(askPublicKey());
  const { items: browsers } = await call<{ items: readonly LocalBrowser[] }>(client, "local_browsers.list", {});
  return { public_key, registered: browsers.find((browser) => browser.public_key === public_key)?.local_browser_id, browsers };
}

/** この Chrome の登録の ID。登録が無いか、拡張機能か API から分からなければ null */
export const registeredBrowser = (client: Client): Promise<LocalBrowser["local_browser_id"] | null> =>
  findOwn(client).then(
    ({ registered }) => registered ?? null,
    () => null,
  );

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
  start(client, { ...place, local_browser_id }, item, reopen, how.isAutomatic);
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
    await navigator.locks.request(STOP_LOCK, async () => {
      await open(client, place, local_browser_id, proof, { isAutomatic: false });
      // 前の「切断」は、つなぎ直せたので取り消す
      keepStop(connection_id, null);
    });
  });
}

// ---- 本人が押すのを待たずにつなぐ ----

/** 自動でつなげなかった接続を、次に試してよい時刻。待っても通らないものは Infinity */
const notBefore = new Map<string, number>();
const automatic = new Map<string, Promise<boolean>>();

/** 押さずにつないでよい、新しい頼みか、途切れた接続。無ければ null。`rows` は新しい順、`end` はこのページで最後に切れた接続、`stops` は送り終えていない「切断」 */
export function automaticOf([latest, before]: readonly BrowserConnection[], end: BrowserEnd | null, stops: readonly BrowserStop[]): BrowserConnection | null {
  // このページで終わらせた理由と、送り終えていない「切断」は、API の一覧に載る前から分かる。載る前の一覧は、途切れたと返すことがある
  const reasonOf = (row: BrowserConnection) => {
    if (row.end_reason !== null && !RESUMABLE_REASONS.has(row.end_reason)) return row.end_reason;
    const known = [...stops, ...(end === null ? [] : [end])].find((one) => one.connection_id === row.connection_id);
    return known?.reason ?? row.end_reason;
  };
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
    const { registered, browsers } = await findOwn(client);
    if (registered === undefined) throw new ConnectError(null);
    // 本人が、ほかの Chrome でつなぐと選んでいる。そちらを待つ
    if (browsers.some((one) => one.chosen_connection_id === connection_id && one.local_browser_id !== registered)) return true;
    // 一覧より先に読む。間に送り終えた「切断」は、一覧の理由に載っている
    const stops = keptStops();
    const row = automaticOf(await connectionsOf(client, place), lastEnd, stops);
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

// ---- ほかの端末からの選択 ----

/** この Chrome の登録の ID。知らせるたびに一覧を読まないよう覚える */
let reported: LocalBrowser["local_browser_id"] | null = null;

/** この Chrome のどれかのページが、接続を持っているか、つなごうとしているか */
const isLinkHeld = async (): Promise<boolean> => ((await navigator.locks.query()).held ?? []).some(({ name }) => name === LINK_LOCK);

/**
 * この Chrome でフロントを開いていることを API へ知らせ、本人がほかの端末で選んだ接続があればつなぐ。登録していない Chrome では何もしない。
 * 失敗は投げない。選んだことは 60 秒残るので、次の知らせでもう一度試す
 */
export async function reportBrowser(client: RouteClient<"R29">): Promise<void> {
  try {
    reported ??= (await findOwn(client)).registered ?? null;
    if (reported === null) return;
    const local_browser_id = reported;
    // 許しは、窓で「すべてのサイト」を許したかだけで決まる。選ばれても、許していない Chrome では窓を出さない
    const state = (await askAllowed()) !== true ? "not_allowed" : (await isLinkHeld()) ? "in_use" : "ready";
    const { item } = await call<{ item: OneItem<"local_browsers.report"> }>(client, "local_browsers.report", { local_browser_id, state });
    if (state === "ready" && item.chosen !== null) await connectChosen(client, item.chosen, local_browser_id);
  } catch (error) {
    // 登録を消したなら、登録し直すまで知らせない
    if (error instanceof ConnectError && error.reason === "not_found") reported = null;
  }
}

/** 本人がほかの端末で選んだ接続に、この Chrome からつなぐ。もうつながったか終わった頼みと、ほかのページがこの Chrome を使っている間は、何もしない */
const connectChosen = (client: Client, { machine_id, session_id, connection_id }: ConnectionPlace, local_browser_id: string): Promise<void> =>
  inTurn(() =>
    navigator.locks.request(LINK_LOCK, { ifAvailable: true }, async (lock) => {
      const place = { machine_id, session_id, connection_id };
      const row = lock === null ? undefined : (await connectionsOf(client, place)).find((one) => one.connection_id === connection_id);
      if (row?.state === "requested") await open(client, place, local_browser_id, await sign(place, row.challenge), { isAutomatic: true });
    }),
  );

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

/** 操作が続いている間だけ持つ、新しい版への切り替えを待たせる印。読み直すと接続が切れる */
function createUseMark(): { operated(): void; rest(): void } {
  let inUse: { readonly release: () => void; timer: number } | null = null;
  const rest = () => {
    if (inUse === null) return;
    window.clearTimeout(inUse.timer);
    inUse.release();
    inUse = null;
  };
  return {
    operated() {
      inUse ??= { release: holdSwitch(READING_LOCK), timer: 0 };
      window.clearTimeout(inUse.timer);
      inUse.timer = window.setTimeout(rest, BROWSER_IN_USE_MS);
    },
    rest,
  };
}

/** 接続の期限を延ばす。もう延ばせなければ、つなぎ直すか終わらせる */
async function extendLink(client: Client, place: ConnectionPlace, of: Live, resuming: Pick<Resuming, "lost">): Promise<void> {
  try {
    const { item } = await call<{ item: OneItem<"browser_connections.extend"> }>(client, "browser_connections.extend", place);
    if (item.developer_mode !== of.link.isDeveloper) update(of, { isDeveloper: item.developer_mode });
  } catch (error) {
    // 通信の失敗なら、次の回にもう一度延ばす
    if (!(error instanceof ConnectError) || error.reason === null || live !== of) return;
    // もう切れている。途切れただけかは、つなぎ直すときに API が決める。ほかは、フィーチャートグルが Off になったなど
    if (error.reason === "browser_connection_closed") resuming.lost();
    else of.end("lost");
  }
}

/** 続きを運べる相手に終わらせたと知らせ、相手が中継を切るのを待ってから `leave` を呼ぶ。中継を切るだけだと、nd ランタイムは途切れたと見て、つなぎ直しを待つ */
function endRelay(worker: Worker, leave: () => void): void {
  const timer = window.setTimeout(leave, LEAVE_MS);
  worker.onmessage = ({ data }: MessageEvent<RelayWorkerOutput>) => {
    if (data.type !== "closed") return;
    window.clearTimeout(timer);
    leave();
  };
  worker.postMessage({ type: "end" } satisfies RelayWorkerInput);
}

type Ended = ConnectionPlace & { readonly local_browser_id: string; readonly reason: EndReason };

/** 終わらせた理由を API に書く */
async function closeInApi(client: Client, { local_browser_id, reason, ...place }: Ended): Promise<void> {
  // 中継が切れただけなら、API が自分で lost と記録する。ここで理由を書くと、途切れただけと分からず、つなぎ直せなくなる
  if (reason === "lost") return;
  if (STOPPED_REASONS.has(reason)) return await sendStop(client, { ...place, local_browser_id, reason }, false);
  // 本人の「切断」でなければ、届かなくても、中継が切れたことを API が次のハートビートで片付ける
  await call(client, "browser_connections.close", { ...place, reason }).catch(() => undefined);
}

/** 中継を切り、API に終わりを書いてから、接続のロックを放す */
function leaveLink(client: Client, worker: Worker, ended: Ended, releaseLink: () => void): void {
  worker.terminate();
  void closeInApi(client, ended).then(() => {
    // API に終わりが載るまで持つ。先に放すと、ほかのページが途切れただけと見てつなぎ直す。届かなかった「切断」は、控えが止める
    releaseLink();
    announceWritten("browser_connections.close");
    resendLater(client);
  });
}

function start(client: Client, { local_browser_id, ...place }: ConnectionPlace & { readonly local_browser_id: string }, opened: Opened, reopen: () => Promise<Opened>, isAutomatic: boolean): void {
  const { session_id, connection_id } = place;
  const worker = new Worker(new URL("./browser-relay.worker.ts", import.meta.url), { type: "module" });
  const toRelay = (message: RelayWorkerInput) => worker.postMessage(message);
  /** 範囲が決まる前に届いた頼み。先に渡すと拡張機能が断り、コンテナの中の口は、本人が許す前につながったと知らせる */
  const early: { channel: number; request: BrowserRequest }[] = [];
  /** 拡張機能へ渡し、答えを待っている命令の番号 */
  const waiting = new Set<number>();
  const use = createUseMark();
  const releaseLink = holdLock(LINK_LOCK, "exclusive");
  /** 拡張機能へ知らせたオリジン */
  const told = new Set<string>();
  let wasLinked = false;
  /** 終わらせた理由。つなぎ直しを頼んでいる間に終わらせたら、開いた接続も同じ理由で切る */
  let closingReason: Disconnected | null = null;
  const stopExtending = startEvery(() => void extendLink(client, place, mine, resuming), EXTEND_EVERY_MS);
  const relay = ({ relay_url, ticket }: Opened) => toRelay({ type: "relay", relayUrl: relay_url, ticket });
  const resuming = createResuming({
    relink: async () => {
      const next = await reopen();
      // 待つ間に終わらせていたら、開いた接続を残さない
      if (live !== mine) return void (await call(client, "browser_connections.close", { ...place, reason: closingReason ?? "failed" }).catch(() => undefined));
      update(mine, { isDeveloper: next.developer_mode });
      relay(next);
    },
    isBusy: () => waiting.size > 0,
    canResume: () => mine.link.scope !== null,
    giveUp: () => mine.end("lost"),
  });
  const pass = ({ channel, request }: { channel: number; request: BrowserRequest }) => {
    waiting.add(channel);
    extension.send({ type: "nd-extension:command", channel, request });
    if (isBrowserOperation(request)) use.operated();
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
    link: { session_id, connection_id, scope: null, isAutomatic, isDeveloper: opened.developer_mode },
    tell({ origins, origins_remaining = 0 }) {
      const added = origins.filter((origin) => !told.has(origin));
      for (const origin of added) told.add(origin);
      // 拡張機能は、つないだ後に API が古いものとして外したオリジンも帯に出し続けるので、出しているものを全部の数から引く
      const rest = origins.length + origins_remaining - told.size;
      const originsRemaining = rest > 0 ? rest : undefined;
      if (originsRemaining !== mine.link.originsRemaining) update(mine, { originsRemaining });
      if (added.length === 0) return;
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
      use.rest();
      lastEnd = { ...place, reason, wasLinked, wasDeveloper: mine.link.isDeveloper && mine.link.scope !== null };
      // 送る前に控える。送り終える前に読み直しても、本人が切ったことを失わない
      if (reason !== "lost" && STOPPED_REASONS.has(reason)) keepStop(connection_id, { ...place, local_browser_id, reason });
      // 続きを運べる相手と一度もつながらずに切れた。自動で繰り返すと、つながっては切れ続ける
      if (reason === "lost" && !wasLinked) notBefore.set(connection_id, Infinity);
      show(null);
      const leave = () => leaveLink(client, worker, { ...place, local_browser_id, reason }, releaseLink);
      if (isLinked) endRelay(worker, leave);
      else leave();
    },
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
