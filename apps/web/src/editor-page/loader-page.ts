import { createRelayEndpoint, EDITOR_PROTOCOL, EDITOR_TICKET_PROTOCOL_PREFIX, type EditorFilePlace, type EditorFileTarget, type RelayEndpoint } from "@nd-factory/core/editor-relay";
import type { EditorPageConfig } from "@nd-factory/contracts/web-config";
import { createEditorLink, type EditorLink, type HttpReply } from "./link.ts";
import { acceptOpen, acceptTicket, EDITOR_MESSAGES, linkRoot, requestChannel, socketPath, type RelayedRequest, type RelayedResponse } from "./protocol.ts";
import type { FrameLink } from "./relay-websocket.ts";

// エディターの読み込むページの中身（エディターのオリジンの /index.html が読む loader.js。docs/nd-factory/detail/session-editor.md の「開くまでの流れ」）。
// 1. 画面（親の窓）へ受けられることを知らせ、postMessage でチケットを受ける。送り元のオリジンと親の窓を確かめてから受け、URL には入れない
// 2. チケットを Sec-WebSocket-Protocol に載せて中継へ 1 本つなぎ、nd ランタイムと鍵を交わす（中身は暗号文だけが中継を通る）
// 3. VS Code の画面を /w/<リンク>/ の枠に開く。その WebSocket（frame.js）と HTTP（Service Worker）を、この 1 本に束ねて運ぶ
// 中継が切れたら画面へ知らせ、新しいチケットが届けばつなぎ直す。VS Code は切れた接続を自分でつなぎ直す
// 4. 画面から開くファイルと行を受け、中継で nd ランタイムへ渡す。nd ランタイムが、開いている VS Code にその行を出させる（URL には入れない）

type LoaderDeps = {
  readonly config: EditorPageConfig;
  readonly linkId: string;
  readonly window: Pick<Window, "addEventListener" | "parent">;
  readonly connect: (url: string, protocols: string[]) => WebSocket;
  readonly channel: (name: string) => Pick<BroadcastChannel, "postMessage" | "onmessage">;
  /** 中継へ初めてつないだときに、VS Code の画面の枠を開く */
  readonly openFrame: (src: string) => void;
};

type Loader = FrameLink & { readonly link: () => EditorLink | null };

/** ファイルの行を開く求めに、nd ランタイムが答えるまで待つ長さ。古い nd ランタイムは答えない */
const OPEN_FILE_TIMEOUT_MS = 30_000;
const PLACES: readonly EditorFilePlace[] = ["worktree", "main"];

/** nd ランタイムの応答から、開いた作業場所を読む。開けなかったか読めなければ null */
function placeOf(reply: HttpReply): EditorFilePlace | null {
  if (reply.status !== 200) return null;
  try {
    const place = (JSON.parse(new TextDecoder().decode(reply.body)) as { place?: unknown }).place;
    return PLACES.find((known) => known === place) ?? null;
  } catch {
    return null;
  }
}

/** 読み込むページの中身。ブラウザーの部品は deps で受け、テストで差し替える */
export function startLoader(deps: LoaderDeps): Loader {
  const { config, linkId } = deps;
  let link: EditorLink | null = null;
  let relay: { readonly socket: WebSocket; readonly endpoint: RelayEndpoint } | null = null;
  let framed = false;
  // 中継へつながっている間は真。つながる前に届いた開く求めは、最後の 1 つだけを残し、つながってから送る
  let live = false;
  let waitingOpen: EditorFileTarget | null = null;

  const tellParent = (type: string, values: Readonly<Record<string, unknown>> = {}): void => deps.window.parent.postMessage({ ...values, type }, config.app_origin);

  const openFile = (target: EditorFileTarget): void => {
    const current = link;
    if (!live || current === null) {
      waitingOpen = target;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<HttpReply>((resolve) => {
      timer = setTimeout(() => resolve({ status: 504, headers: {}, body: new Uint8Array() }), OPEN_FILE_TIMEOUT_MS);
    });
    void Promise.race([current.openFile(target), late]).then((reply) => {
      clearTimeout(timer);
      tellParent(EDITOR_MESSAGES.opened, { place: placeOf(reply) });
    });
  };

  const connect = async (ticket: string): Promise<void> => {
    // 前の接続は閉じ、その接続と要求は切れたものとして返す（VS Code が新しい接続でつなぎ直す）
    relay?.socket.close();
    relay = null;
    link?.drop();
    link = null;
    live = false;
    const socket = deps.connect(config.relay_url, [EDITOR_PROTOCOL, `${EDITOR_TICKET_PROTOCOL_PREFIX}${ticket}`]);
    let current: EditorLink | null = null;
    const endpoint = await createRelayEndpoint("browser", { send: (text) => (socket.readyState === WebSocket.OPEN ? socket.send(text) : undefined) }, (items) => current?.receive(items));
    const opened = createEditorLink((item) => endpoint.send(item));
    current = opened;
    link = opened;
    relay = { socket, endpoint };
    const closed = (): void => {
      endpoint.close();
      opened.drop();
      if (relay?.socket !== socket) return;
      relay = null;
      link = null;
      live = false;
      tellParent(EDITOR_MESSAGES.closed);
    };
    const started = (): void => {
      endpoint.start();
      live = true;
      tellParent(EDITOR_MESSAGES.linked);
      const waiting = waitingOpen;
      waitingOpen = null;
      if (waiting !== null) openFile(waiting);
      if (framed) return;
      framed = true;
      deps.openFrame(`${linkRoot(linkId)}/`);
    };
    socket.addEventListener("message", (event: MessageEvent) => {
      if (typeof event.data !== "string") return;
      // 鍵の食い違いと改ざんは接続の誤りにする。中身はどこにも書かない
      endpoint.receive(event.data).catch(() => socket.close());
    });
    socket.addEventListener("close", closed);
    // 鍵を作る間に開くか閉じていれば、出来事を待たずに進める
    if (socket.readyState === WebSocket.OPEN) started();
    else if (socket.readyState === WebSocket.CLOSED) closed();
    else socket.addEventListener("open", started);
  };

  deps.window.addEventListener("message", (event: MessageEvent) => {
    const expected = { appOrigin: config.app_origin, parent: deps.window.parent };
    const ticket = acceptTicket(event, expected);
    if (ticket !== null) void connect(ticket);
    const target = acceptOpen(event, expected);
    if (target !== null) openFile(target);
  });

  // Service Worker が渡す、VS Code の画面の HTTP の要求
  const requests = deps.channel(requestChannel(linkId));
  requests.onmessage = (event: MessageEvent<RelayedRequest | RelayedResponse>) => {
    const data = event.data;
    if (data.type !== "request") return;
    const current = link;
    const reply = current === null ? Promise.resolve({ status: 502, headers: {}, body: new Uint8Array() }) : current.request(data.head, new Uint8Array(data.body));
    void reply.then(({ status, headers, body }) => requests.postMessage({ type: "response", id: data.id, status, headers, body: body.slice().buffer } satisfies RelayedResponse));
  };

  tellParent(EDITOR_MESSAGES.ready);
  return {
    link: () => link,
    openSocket(url, sink) {
      const path = socketPath(url, linkId);
      return path === null || link === null ? null : link.openSocket(path, sink);
    },
  };
}
