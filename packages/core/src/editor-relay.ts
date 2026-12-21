// セッションのエディターの中継の運び方（docs/nd-factory/detail/session-editor.md の「中継の運び方」）。ブラウザーのエディターのページと nd ランタイムが、
// 中継（API Gateway の WebSocket と Lambda）を挟んで、VS Code の通信を運ぶ。中継は通の中身を開かずに相手へ渡すだけで、ここは両端の部品である。
// - 8 ミリ秒の間に出た通信（項目）を 1 つの包みに束ね、400 バイトを超えたら縮め（deflate）、暗号化し、base64 にして 32,000 字ずつの通に分ける
// - 通に番号を付け、受け手が並べ直す。受け取った番号を相手へ返し（ack）、返っていない通は 32 通までしか送らない。返らない通は送り直す
// - 暗号は、つなぐたびに作る P-256 の鍵の組を最初の通（hello）で交わし、ECDH と HKDF-SHA-256 で向きごとの AES-256-GCM の鍵を作る
// フロントでも動くよう node: の組み込みを読まず、Web Crypto と CompressionStream だけを使う（sealed-code.ts と同じ決まり）

/** 運び方の数（設計の値）。API Gateway は 32 KB を超えるフレームで接続を切るので、1 通の本文を 32,000 字にし、頭の番号を足しても収める */
export const RELAY_LIMITS = {
  chunkChars: 32_000,
  windowFrames: 32,
  compressOverBytes: 400,
  bundleMs: 8,
  retransmitMs: 1_500,
  /** 1 つの包みを開いた後の大きさの上限。縮めた通で大きなメモリを取らせない */
  maxPacketBytes: 64 * 1024 * 1024,
} as const;

/** 1 通の大きさの上限（API Gateway の 1 フレーム 32 KB） */
export const RELAY_MAX_FRAME_BYTES = 32 * 1024;

export type RelaySide = "browser" | "runtime";

/** 運ぶ通信の 1 つ。channel は束ねた中の VS Code の接続か HTTP の要求の番号、kind はその種類（RELAY_KINDS） */
export type RelayItem = { readonly channel: number; readonly kind: number; readonly data: Uint8Array };

/**
 * 項目の種類。開く（中身は URL の path と query）・中身・閉じる・HTTP の要求と応答・ファイルの行を開く。
 * ファイルの行を開く（openFile）は、フロントのファイルの名前から、開いている VS Code にその行を出させる。中身は EditorFileTarget の JSON で、
 * nd ランタイムは同じ番号の httpResponse で、開いた作業場所（EditorFilePlace）の JSON を返す。
 * ファイルの操作（files）は、一覧・読む・書く・名前の検索・中身の検索・変わった知らせを運ぶ。中身と答えの形は editor-files.ts にある
 */
export const RELAY_KINDS = { open: 1, text: 2, binary: 3, close: 4, httpRequest: 5, httpResponse: 6, openFile: 7, files: 8 } as const;

/**
 * 開くファイルと行。path はリポジトリの作業場所からの相対の path、issue は実行の作業場所（`.worktrees/run/<番号>/`）を先に探す Issue の番号。
 * 開くファイルと行は URL に入れず、この項目だけで運ぶ（docs/nd-factory/detail/web-screens.md の「エディターのパネル」）
 */
export type EditorFileTarget = { readonly path: string; readonly line: number; readonly issue: number | null };
/** ファイルを開いた作業場所。worktree は実行の作業場所、main はメインの作業場所 */
export type EditorFilePlace = "worktree" | "main";

const FILE_PATH_MAX = 1_024;
const LINE_MAX = 9_999_999;

/** 作業場所からの相対の path として受けてよいか。上の階層・絶対の path・制御文字・`-` で始まる名前は受けない */
export function isWorkspacePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > FILE_PATH_MAX || path.includes("\\") || [...path].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) return false;
  return !path.split("/").some((part) => part === "" || part === "." || part === ".." || part.startsWith("-"));
}

/** 受けた値が、開いてよいファイルと行なら返す。path は isWorkspacePath で確かめる */
export function editorFileTarget(value: unknown): EditorFileTarget | null {
  if (typeof value !== "object" || value === null) return null;
  const { path, line, issue } = value as Record<string, unknown>;
  if (!isWorkspacePath(path)) return null;
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1 || line > LINE_MAX) return null;
  if (issue !== null && (typeof issue !== "number" || !Number.isInteger(issue) || issue < 1 || issue > LINE_MAX)) return null;
  return { path, line, issue };
}

/** ブラウザーが `Sec-WebSocket-Protocol` に載せる、運び方の名前。中継はこれを選んで返す */
export const EDITOR_PROTOCOL = "nd-editor.v1";
/** ブラウザーが `Sec-WebSocket-Protocol` に載せるチケットの頭（`nd-ticket.<チケット>`）。URL には入れない */
export const EDITOR_TICKET_PROTOCOL_PREFIX = "nd-ticket.";
/** nd ランタイムがチケットを載せるヘッダー */
export const EDITOR_TICKET_HEADER = "nd-editor-ticket";

/** HTTP の要求（RELAY_KINDS.httpRequest）と応答（httpResponse）の頭。path は `/` で始まる URL の path と query */
export type RelayHttpRequestHead = { readonly method: string; readonly path: string; readonly headers: Readonly<Record<string, string>> };
export type RelayHttpResponseHead = { readonly status: number; readonly headers: Readonly<Record<string, string>> };

/** HTTP の頭と本文を 1 つの項目の中身にする。頭の長さ（4 バイト）・頭の JSON・本文 */
export function encodeHttp(head: RelayHttpRequestHead | RelayHttpResponseHead, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const json = new TextEncoder().encode(JSON.stringify(head));
  const out = new Uint8Array(4 + json.length + body.length);
  new DataView(out.buffer).setUint32(0, json.length);
  out.set(json, 4);
  out.set(body, 4 + json.length);
  return out;
}

/** encodeHttp の逆。頭が欠けているか JSON でなければ投げる */
export function decodeHttp(data: Uint8Array): { readonly head: Record<string, unknown>; readonly body: Uint8Array } {
  if (data.length < 4) throw new RelayProtocolError("HTTP の頭が欠けている");
  const length = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0);
  if (4 + length > data.length) throw new RelayProtocolError("HTTP の頭が欠けている");
  const head: unknown = JSON.parse(new TextDecoder().decode(data.subarray(4, 4 + length)));
  if (typeof head !== "object" || head === null || Array.isArray(head)) throw new RelayProtocolError("HTTP の頭が読めない");
  return { head: head as Record<string, unknown>, body: data.subarray(4 + length) };
}

export type RelayTransport = { send(text: string): void };

export type RelayEndpoint = {
  /** 最初の通（公開鍵）を送る */
  start(): void;
  /** 項目を送る列に入れる。束ねる時間の後にまとめて送る */
  send(item: RelayItem): void;
  /** 相手から届いた通を受ける。運び方の決まりに合わない通（API Gateway の誤りの知らせなど）は捨てる。鍵の食い違い・改ざんは投げる */
  receive(text: string): Promise<void>;
  /** 束ねる時間を待たずに送る */
  flush(): Promise<void>;
  /** 送ったが相手が受け取りを返していない通の数 */
  inFlight(): number;
  /** 時計を止める */
  close(): void;
};

export type RelayEndpointOptions = { readonly bundleMs?: number; readonly retransmitMs?: number };

export class RelayProtocolError extends Error {
  override name = "RelayProtocolError";
}

const CURVE = { name: "ECDH", namedCurve: "P-256" } as const;
const INFO = { browser: "nd-factory/editor-relay/v1/browser-to-runtime", runtime: "nd-factory/editor-relay/v1/runtime-to-browser" } as const;
const ITEM_HEADER_BYTES = 9;
const RAW = 0;
const DEFLATED = 1;

type Subtle = typeof globalThis.crypto.subtle;
type Key = Awaited<ReturnType<Subtle["importKey"]>>;
const subtle = (): Subtle => globalThis.crypto.subtle;

/** バイト列を base64（標準の字）にする。大きな値でも引数の数の上限に当たらないよう、区切って文字にする */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const base64url = (bytes: Uint8Array): string => toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const fromBase64url = (text: string): Uint8Array<ArrayBuffer> => fromBase64(text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (text.length % 4)) % 4));

/** 項目を 1 つのバイト列に並べる。項目ごとに channel（4 バイト）・kind（1 バイト）・長さ（4 バイト）・中身 */
export function encodeItems(items: readonly RelayItem[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(items.reduce((sum, item) => sum + ITEM_HEADER_BYTES + item.data.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const item of items) {
    view.setUint32(at, item.channel);
    view.setUint8(at + 4, item.kind);
    view.setUint32(at + 5, item.data.length);
    out.set(item.data, at + ITEM_HEADER_BYTES);
    at += ITEM_HEADER_BYTES + item.data.length;
  }
  return out;
}

export function decodeItems(bytes: Uint8Array): RelayItem[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const items: RelayItem[] = [];
  let at = 0;
  while (at < bytes.length) {
    if (at + ITEM_HEADER_BYTES > bytes.length) throw new RelayProtocolError("項目の頭が欠けている");
    const length = view.getUint32(at + 5);
    const end = at + ITEM_HEADER_BYTES + length;
    if (end > bytes.length) throw new RelayProtocolError("項目の中身が欠けている");
    items.push({ channel: view.getUint32(at), kind: view.getUint8(at + 4), data: bytes.slice(at + ITEM_HEADER_BYTES, end) });
    at = end;
  }
  return items;
}

async function transform(data: Uint8Array<ArrayBuffer>, stream: CompressionStream | DecompressionStream, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = new Blob([data]).stream().pipeThrough(stream).getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new RelayProtocolError("包みが大きすぎる");
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** 包みの通し番号から、向きごとの鍵で 1 回だけ使う IV を作る（12 バイトの末尾 8 バイトに番号） */
function ivOf(packet: number): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setBigUint64(4, BigInt(packet));
  return iv;
}

type Keys = { readonly send: Key; readonly receive: Key };

async function deriveKeys(side: RelaySide, privateKey: Key, own: Uint8Array<ArrayBuffer>, peer: Uint8Array<ArrayBuffer>): Promise<Keys> {
  const peerKey = await subtle().importKey("raw", peer, CURVE, false, []);
  const shared = await subtle().deriveBits({ name: "ECDH", public: peerKey }, privateKey, 256);
  const base = await subtle().importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  // 塩は、ブラウザーの公開鍵と nd ランタイムの公開鍵をこの順につないだもの。両端で同じ値になる
  const [browser, runtime] = side === "browser" ? [own, peer] : [peer, own];
  const salt = new Uint8Array(browser.length + runtime.length);
  salt.set(browser, 0);
  salt.set(runtime, browser.length);
  const key = async (from: RelaySide, usage: "encrypt" | "decrypt"): Promise<Key> =>
    await subtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: new TextEncoder().encode(INFO[from]) }, base, { name: "AES-GCM", length: 256 }, false, [usage]);
  const other: RelaySide = side === "browser" ? "runtime" : "browser";
  return { send: await key(side, "encrypt"), receive: await key(other, "decrypt") };
}

// 通の形。h<公開鍵>・H<公開鍵>（受けた h への返し）・d<番号>.<包みの終わりなら 1>.<受け取った番号>:<base64 の一部>・a<受け取った番号>
const DATA_FRAME = /^d(\d{1,15})\.([01])\.(\d{1,15}):([A-Za-z0-9+/=]*)$/;
const ACK_FRAME = /^a(\d{1,15})$/;
const HELLO_FRAME = /^([hH])([A-Za-z0-9_-]{87})$/;

type Outgoing = { readonly n: number; readonly last: boolean; readonly chunk: string; sentAt: number | null };

/** 中継の片端を作る。onItems は、包みを開いた順（送られた順）に呼ばれる */
export async function createRelayEndpoint(side: RelaySide, transport: RelayTransport, onItems: (items: RelayItem[]) => void, options: RelayEndpointOptions = {}): Promise<RelayEndpoint> {
  const bundleMs = options.bundleMs ?? RELAY_LIMITS.bundleMs;
  const retransmitMs = options.retransmitMs ?? RELAY_LIMITS.retransmitMs;
  const pair = await subtle().generateKey(CURVE, false, ["deriveBits"]);
  const own = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
  const ownText = base64url(own);
  let peerText: string | null = null;
  let keys: Keys | null = null;

  let queue: RelayItem[] = [];
  let bundleTimer: ReturnType<typeof setTimeout> | null = null;
  let retransmitTimer: ReturnType<typeof setTimeout> | null = null;
  // 送る側: 次の通の番号・次の包みの番号・相手が受け取った番号・送り待ちと返り待ちの通
  let nextFrame = 1;
  let nextSendPacket = 0;
  let peerAcked = 0;
  const outbox: Outgoing[] = [];
  // 受ける側: 次に待つ通の番号・先に届いた通・包みの途中の字・次の包みの番号・最後に返した番号
  let expected = 1;
  const early = new Map<number, { last: boolean; chunk: string }>();
  let partial: string[] = [];
  let nextReceivePacket = 0;
  let ackSent = 0;
  let sending: Promise<void> = Promise.resolve();
  let receiving: Promise<void> = Promise.resolve();
  let closed = false;

  const acked = (): number => expected - 1;

  const pump = (): void => {
    const now = Date.now();
    for (const frame of outbox) {
      if (frame.n - peerAcked > RELAY_LIMITS.windowFrames) break;
      if (frame.sentAt !== null && now - frame.sentAt < retransmitMs) continue;
      frame.sentAt = now;
      ackSent = acked();
      transport.send(`d${frame.n}.${frame.last ? 1 : 0}.${ackSent}:${frame.chunk}`);
    }
    if (outbox.length > 0 && retransmitTimer === null && !closed) {
      retransmitTimer = setTimeout(() => {
        retransmitTimer = null;
        pump();
      }, retransmitMs);
    }
  };

  const seal = async (items: RelayItem[]): Promise<void> => {
    if (keys === null) throw new RelayProtocolError("鍵を交わす前に送った");
    const plain = encodeItems(items);
    const deflate = plain.length > RELAY_LIMITS.compressOverBytes;
    const body = deflate ? await transform(plain, new CompressionStream("deflate-raw"), Number.MAX_SAFE_INTEGER) : plain;
    const framed = new Uint8Array(body.length + 1);
    framed[0] = deflate ? DEFLATED : RAW;
    framed.set(body, 1);
    const sealed = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv: ivOf(nextSendPacket) }, keys.send, framed));
    nextSendPacket += 1;
    const text = toBase64(sealed);
    for (let at = 0; at < text.length; at += RELAY_LIMITS.chunkChars) {
      outbox.push({ n: nextFrame, last: at + RELAY_LIMITS.chunkChars >= text.length, chunk: text.slice(at, at + RELAY_LIMITS.chunkChars), sentAt: null });
      nextFrame += 1;
    }
  };

  const flush = async (): Promise<void> => {
    if (bundleTimer !== null) {
      clearTimeout(bundleTimer);
      bundleTimer = null;
    }
    if (keys === null) return;
    const items = queue;
    queue = [];
    sending = sending.then(async () => {
      if (items.length > 0) await seal(items);
      pump();
      // 送る通が無くても、受け取った番号が進んでいれば返す
      if (acked() !== ackSent) {
        ackSent = acked();
        transport.send(`a${ackSent}`);
      }
    });
    await sending;
  };

  const schedule = (): void => {
    if (bundleTimer !== null || closed) return;
    bundleTimer = setTimeout(() => {
      bundleTimer = null;
      void flush();
    }, bundleMs);
  };

  const open = async (text: string): Promise<void> => {
    if (keys === null) throw new RelayProtocolError("鍵を交わす前に中身が届いた");
    const sealed = fromBase64(text);
    let framed: Uint8Array<ArrayBuffer>;
    try {
      framed = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: ivOf(nextReceivePacket) }, keys.receive, sealed));
    } catch {
      throw new RelayProtocolError("包みを開けない（鍵が違うか、改ざんされた）");
    }
    nextReceivePacket += 1;
    const body = framed.subarray(1);
    const plain = framed[0] === DEFLATED ? await transform(body, new DecompressionStream("deflate-raw"), RELAY_LIMITS.maxPacketBytes) : body;
    onItems(decodeItems(plain));
  };

  const takeAck = (value: number): void => {
    if (value <= peerAcked) return;
    peerAcked = Math.min(value, nextFrame - 1);
    while (outbox.length > 0 && (outbox[0]?.n ?? Infinity) <= peerAcked) outbox.shift();
    if (outbox.length === 0 && retransmitTimer !== null) {
      clearTimeout(retransmitTimer);
      retransmitTimer = null;
    }
  };

  /** 次に待つ番号から続いて届いている通を並べ、包みの終わりまで揃ったら開く */
  const drain = async (): Promise<void> => {
    for (let frame = early.get(expected); frame !== undefined; frame = early.get(expected)) {
      early.delete(expected);
      expected += 1;
      partial.push(frame.chunk);
      if (frame.last) {
        const text = partial.join("");
        partial = [];
        await open(text);
      }
    }
  };

  const takeData = async (n: number, last: boolean, chunk: string): Promise<void> => {
    if (n < expected) return;
    // 送り手は返っていない通を 32 通までしか送らないので、それより先の番号は決まりに反する
    if (n >= expected + RELAY_LIMITS.windowFrames * 2) throw new RelayProtocolError("番号が先に進みすぎている");
    early.set(n, { last, chunk });
    // 相手の公開鍵の通より先に中身の通が届いたら（中継が順を入れ替えた）、鍵を交わすまで待たせる
    if (keys !== null) await drain();
  };

  const takeHello = async (kind: string, text: string): Promise<void> => {
    if (peerText !== null) {
      if (text !== peerText) throw new RelayProtocolError("相手の公開鍵が途中で変わった");
      return;
    }
    peerText = text;
    keys = await deriveKeys(side, pair.privateKey, own, fromBase64url(text));
    // 先につないだ側の hello は、相手がまだいなくて中継が捨てている。受けた h には H で返す
    if (kind === "h") transport.send(`H${ownText}`);
    await drain();
    if (queue.length > 0) await flush();
  };

  return {
    start() {
      transport.send(`h${ownText}`);
    },
    send(item) {
      queue.push(item);
      if (keys !== null) schedule();
    },
    async receive(text) {
      const step = async (): Promise<void> => {
        const data = DATA_FRAME.exec(text);
        if (data !== null) {
          takeAck(Number(data[3]));
          await takeData(Number(data[1]), data[2] === "1", data[4] ?? "");
          schedule();
          pump();
          return;
        }
        const ack = ACK_FRAME.exec(text);
        if (ack !== null) {
          takeAck(Number(ack[1]));
          pump();
          return;
        }
        const hello = HELLO_FRAME.exec(text);
        if (hello !== null) await takeHello(hello[1] ?? "", hello[2] ?? "");
      };
      receiving = receiving.then(step);
      await receiving;
    },
    flush,
    inFlight: () => outbox.filter((frame) => frame.sentAt !== null).length,
    close() {
      closed = true;
      if (bundleTimer !== null) clearTimeout(bundleTimer);
      if (retransmitTimer !== null) clearTimeout(retransmitTimer);
      bundleTimer = null;
      retransmitTimer = null;
    },
  };
}
