// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 外部ではなく、docker exec の標準入出力の上でコンテナの中の code-server へ HTTP を送る（横断の部品の外部の呼び出しは、ネットワークの宛先だけを扱う）
import { type IncomingHttpHeaders, request as httpRequestOf, type RequestOptions } from "node:http";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import type { SessionEditorInstruction } from "@nd-factory/contracts/machine-endpoint";
import { EDITOR_FILE_EVENT_CHANNEL, type EditorFileReply, editorFileRequest } from "@nd-factory/core/editor-files";
import { isSessionContainer, type localSessionStateKind } from "@nd-factory/contracts/rows/local";
import { createRelayEndpoint, decodeHttp, EDITOR_TICKET_HEADER, editorFileTarget, type EditorFileTarget, encodeHttp, RELAY_KINDS, RELAY_LIMITS, RelayProtocolError, type RelayEndpoint, type RelayEndpointOptions, type RelayItem } from "@nd-factory/core/editor-relay";
import WebSocket, { type ClientOptions } from "ws";
import type { z } from "zod";
import type { CommandRunner } from "./command.ts";
import { SCRIPT } from "./session-containers.ts";

// セッションのエディター（docs/nd-factory/detail/session-editor.md の「コンテナの中」「AI が編集しているファイル」）の、nd ランタイムの側。
// code-server の起動の引数と、標準入出力とソケットの橋渡しは session.sh の editor にあり、ここは docker の引数を組むことと、中継へのつなぎである

/** 拡張機能を入れる先（Open VSX）。Microsoft の Marketplace は、利用規約で VS Code 以外から使えない */
const EDITOR_EXTENSIONS_GALLERY = JSON.stringify({
  serviceUrl: "https://open-vsx.org/vscode/gallery",
  itemUrl: "https://open-vsx.org/vscode/item",
  resourceUrlTemplate: "https://open-vsx.org/vscode/unpkg/{publisher}/{name}/{version}/{path}",
});

/**
 * エディターの接続 1 本の docker の引数。接続ごとに 1 本打ち、標準入出力が code-server のソケットへつながる。
 * コンテナの引数（ポートの公開なし・--cap-drop ALL・no-new-privileges）は変えず、exec に渡す環境変数は EXTENSIONS_GALLERY だけにする
 */
export function editorExecArgs(container: string, repository: string): string[] {
  return ["exec", "--interactive", "--env", `EXTENSIONS_GALLERY=${EDITOR_EXTENSIONS_GALLERY}`, container, ...SCRIPT, "editor", repository];
}

/**
 * ファイルの操作（一覧・読む・書く・名前の検索・中身の検索・変わった知らせ）の docker の引数。エディターの接続ごとに 1 本だけ打ち、
 * 標準入出力でコンテナの中の nd ランタイムの editor-files と 1 行 1 つの JSON をやり取りする
 */
export function editorFilesArgs(container: string, repository: string): string[] {
  return ["exec", "--interactive", container, ...SCRIPT, "editor-files", repository];
}

/**
 * 開いている VS Code に、ファイルのその行を出させる docker の引数。issue があれば、実行の作業場所（`.worktrees/run/<番号>/`）に
 * そのファイルが残っていればそちらを開く。手順は開いた作業場所（worktree か main）を標準出力に書く
 */
function editorOpenArgs(container: string, repository: string, target: EditorFileTarget): string[] {
  return ["exec", container, ...SCRIPT, "editor-open", repository, target.path, String(target.line), ...(target.issue === null ? [] : [String(target.issue)])];
}

type ConversationState = z.infer<typeof localSessionStateKind>;

/** 会話が作業中（working）の間は読むだけにする。指示待ち・要対応・終わった会話は編集できる */
export const editorReadonly = (state: ConversationState): boolean => state === "working";

type ReportedConversation = { readonly container_id: string; readonly role: string; readonly started_at: string; readonly state?: { readonly kind: ConversationState } | undefined };

/** セッションのコンテナごとの、人の話す会話のうち最後に始まったものの状態。状態の分からない会話と、コンテナの外の会話は除く */
export function organizerStates(conversations: readonly ReportedConversation[]): Map<string, ConversationState> {
  const latest = new Map<string, { readonly at: number; readonly kind: ConversationState }>();
  for (const one of conversations) {
    if (one.role !== "organizer" || one.state === undefined || !isSessionContainer(one.container_id)) continue;
    const at = Date.parse(one.started_at);
    const seen = latest.get(one.container_id);
    if (seen === undefined || at >= seen.at) latest.set(one.container_id, { at, kind: one.state.kind });
  }
  return new Map([...latest].map(([id, { kind }]) => [id, kind]));
}

/** 読むだけの切り替えの docker の引数 */
export function editorReadonlyArgs(container: string, state: ConversationState): string[] {
  return ["exec", container, ...SCRIPT, "editor-readonly", editorReadonly(state) ? "on" : "off"];
}

// ---- 中継へのつなぎ（docs/nd-factory/detail/session-editor.md の「開くまでの流れ」「中継の運び方」） ----
// 指示で受けたエディターごとに、起こす合図の WebSocket とは別に中継へ 1 本つなぐ（登録の token を使わないので、要求を 1 本ずつ送る列に入れない）。
// ブラウザーが束ねて送る VS Code の接続と HTTP の要求（項目の channel）ごとに docker exec -i を 1 本打ち、その標準入出力の上で code-server へ
// WebSocket か HTTP を開く。中身は運び方（packages/core の editor-relay）が暗号化するので、中継には暗号文しか見えない。
// チケット・通の中身・接続の ID はログに出さない。ログは出来事と理由のコードだけにする

/** エディターの接続 1 本（docker exec -i）。stream は標準入出力で、code-server のソケットへつながる */
export type EditorExec = { readonly stream: Duplex; kill(): void };

export type EditorLinkDeps = {
  /** 中継へつなぐ。既定は ws で、チケットはヘッダーに載せ、Origin を送らない */
  readonly connect?: (url: string, ticket: string) => WebSocket;
  /** docker exec -i を打つ。args は editorExecArgs の値。打てなければ投げる */
  readonly exec: (args: readonly string[]) => Promise<EditorExec>;
  /** 読むだけの切り替えを打つ docker の実行器 */
  readonly docker: CommandRunner;
  /** セッションのコンテナの名前 */
  readonly container: (sessionId: string) => string;
  readonly log: (kind: string, fields?: Record<string, unknown>) => void;
  readonly relayOptions?: RelayEndpointOptions;
};

export type EditorLinks = {
  /** 指示で受けたエディターへつなぐ。もうつないでいるエディターは受けない */
  accept(editors: readonly SessionEditorInstruction[]): void;
  /** 会話の状態（セッションの ID ごとの、人の話す会話の状態）に合わせて、つないでいるセッションを読むだけにするか戻す */
  follow(states: ReadonlyMap<string, ConversationState>): void;
  /** つないでいるエディターの数 */
  size(): number;
  /** すべて切る（止めるとき） */
  closeAll(): void;
};

/** 1 つのエディターで同時に開く VS Code の接続と HTTP の要求の上限。超えた分は開かずに閉じる */
const CHANNELS_MAX = 64;
/** code-server の HTTP の応答の上限（運び方の 1 つの包みの上限と同じ） */
const RESPONSE_MAX_BYTES = RELAY_LIMITS.maxPacketBytes;

/** code-server の HTTP の応答をこの大きさ（バイト）まで受けて運ぶか。超えたら 502 を返す */
export const responseFits = (size: number): boolean => size <= RESPONSE_MAX_BYTES;
/** ブラウザーから受けても code-server へ渡さないヘッダー（つなぎ方はこちらで決める） */
const DROPPED_HEADERS = new Set(["host", "connection", "upgrade", "keep-alive", "transfer-encoding", "proxy-connection", "te", "trailer", "origin", "cookie"]);

const defaultConnect = (url: string, ticket: string): WebSocket => new WebSocket(url, { headers: { [EDITOR_TICKET_HEADER]: ticket }, perMessageDeflate: false });

type Channel = { readonly exec: Promise<EditorExec>; socket: WebSocket | null; readonly queue: { data: Buffer; binary: boolean }[] };

/** 打った docker exec の標準入出力を、http と ws の createConnection の非同期の形（oncreate）で渡す */
const connectionOf =
  (exec: Promise<EditorExec>) =>
  (_options: unknown, oncreate: (error: Error | null, socket?: Duplex) => void): undefined => {
    exec.then(
      ({ stream }) => oncreate(null, stream),
      (error: unknown) => oncreate(error instanceof Error ? error : new Error("docker exec を打てない")),
    );
    return undefined;
  };

const utf8 = (data: Uint8Array): string => new TextDecoder().decode(data);
const isPath = (value: unknown): value is string => typeof value === "string" && value.startsWith("/") && !value.startsWith("//") && value.length <= 8_192;

function requestHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof raw !== "object" || raw === null) return out;
  for (const [name, value] of Object.entries(raw)) if (typeof value === "string" && !DROPPED_HEADERS.has(name.toLowerCase())) out[name.toLowerCase()] = value;
  return { ...out, host: "localhost", connection: "close" };
}

function responseHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) if (value !== undefined && name !== "connection" && name !== "transfer-encoding") out[name] = Array.isArray(value) ? value.join(", ") : value;
  return out;
}

export function createEditorLinks(deps: EditorLinkDeps): EditorLinks {
  const connect = deps.connect ?? defaultConnect;
  const links = new Map<string, { readonly sessionId: string; close(): void }>();
  const starting = new Set<string>();
  const states = new Map<string, ConversationState>();
  const applied = new Map<string, boolean>();
  const applying = new Set<string>();

  /** セッションの読むだけを、知っている会話の状態に合わせる。分からなければ変えない */
  const applyReadonly = (sessionId: string): void => {
    const state = states.get(sessionId);
    if (state === undefined || applying.has(sessionId) || applied.get(sessionId) === editorReadonly(state)) return;
    applying.add(sessionId);
    void deps
      .docker(editorReadonlyArgs(deps.container(sessionId), state), { timeoutMs: 30_000 })
      .then(
        (result) => {
          if (result.code === 0) applied.set(sessionId, editorReadonly(state));
          else deps.log("editor_readonly_failed", { reason: `exit_${result.code}` });
        },
        () => deps.log("editor_readonly_failed", { reason: "spawn" }),
      )
      .finally(() => {
        applying.delete(sessionId);
        // 打っている間に状態が変わっていれば、合わせ直す
        if (links.size > 0 && [...links.values()].some((link) => link.sessionId === sessionId)) applyReadonly(sessionId);
      });
  };

  const start = async (editor: SessionEditorInstruction): Promise<void> => {
    const channels = new Map<number, Channel>();
    const args = editorExecArgs(deps.container(editor.session_id), editor.repository);
    let socket: WebSocket | null = null;
    let closed = false;

    const send = (item: RelayItem): void => endpoint.send(item);
    const dropChannel = (id: number, notify: boolean): void => {
      const channel = channels.get(id);
      if (channel === undefined) return;
      channels.delete(id);
      channel.socket?.terminate();
      channel.exec.then(
        (exec) => exec.kill(),
        () => undefined,
      );
      if (notify && !closed) send({ channel: id, kind: RELAY_KINDS.close, data: new Uint8Array() });
    };

    const openSocket = (id: number, path: string): void => {
      const exec = deps.exec(args);
      const channel: Channel = { exec, socket: null, queue: [] };
      channels.set(id, channel);
      const ws = new WebSocket(`ws://localhost${path}`, { createConnection: connectionOf(exec) as unknown as ClientOptions["createConnection"], perMessageDeflate: false, maxPayload: RESPONSE_MAX_BYTES });
      channel.socket = ws;
      ws.on("open", () => {
        for (const { data, binary } of channel.queue.splice(0)) ws.send(data, { binary });
      });
      ws.on("message", (data: Buffer, binary: boolean) => send({ channel: id, kind: binary ? RELAY_KINDS.binary : RELAY_KINDS.text, data: new Uint8Array(data) }));
      ws.on("error", () => undefined);
      ws.on("close", () => dropChannel(id, true));
    };

    const httpRequest = (id: number, data: Uint8Array): void => {
      const reply = (status: number, headers: Record<string, string>, body: Uint8Array): void => {
        if (!channels.has(id)) return;
        dropChannel(id, false);
        send({ channel: id, kind: RELAY_KINDS.httpResponse, data: encodeHttp({ status, headers }, body) });
      };
      let head: Record<string, unknown>;
      let body: Uint8Array;
      try {
        ({ head, body } = decodeHttp(data));
      } catch {
        send({ channel: id, kind: RELAY_KINDS.httpResponse, data: encodeHttp({ status: 400, headers: {} }, new Uint8Array()) });
        return;
      }
      const method = typeof head["method"] === "string" && /^[A-Z]{3,7}$/.test(head["method"]) ? head["method"] : null;
      if (method === null || !isPath(head["path"])) {
        send({ channel: id, kind: RELAY_KINDS.httpResponse, data: encodeHttp({ status: 400, headers: {} }, new Uint8Array()) });
        return;
      }
      const exec = deps.exec(args);
      channels.set(id, { exec, socket: null, queue: [] });
      const req = httpRequestOf({ method, path: head["path"], headers: requestHeaders(head["headers"]), createConnection: connectionOf(exec) as unknown as RequestOptions["createConnection"] }, (res) => {
        const parts: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (!responseFits(size)) {
            res.destroy();
            reply(502, {}, new Uint8Array());
            return;
          }
          parts.push(chunk);
        });
        res.on("end", () => reply(res.statusCode ?? 502, responseHeaders(res.headers), new Uint8Array(Buffer.concat(parts))));
        res.on("error", () => reply(502, {}, new Uint8Array()));
      });
      req.on("error", () => reply(502, {}, new Uint8Array()));
      req.end(Buffer.from(body));
    };

    // 画面のファイルの名前から、開いている VS Code にその行を出させる。答えは同じ番号の HTTP の応答で返す
    const openFile = (id: number, data: Uint8Array): void => {
      const reply = (status: number, place: string | null): void => {
        if (closed) return;
        send({ channel: id, kind: RELAY_KINDS.httpResponse, data: encodeHttp({ status, headers: {} }, new TextEncoder().encode(place === null ? "" : JSON.stringify({ place }))) });
      };
      let target: EditorFileTarget | null;
      try {
        target = editorFileTarget(JSON.parse(utf8(data)));
      } catch {
        target = null;
      }
      if (target === null) return reply(400, null);
      void deps.docker(editorOpenArgs(deps.container(editor.session_id), editor.repository, target), { timeoutMs: 30_000 }).then(
        (result) => {
          const place = result.stdout.trim();
          if (result.code === 0 && (place === "worktree" || place === "main")) return reply(200, place);
          deps.log("editor_open_failed", { reason: `exit_${result.code}` });
          reply(502, null);
        },
        () => {
          deps.log("editor_open_failed", { reason: "spawn" });
          reply(502, null);
        },
      );
    };
    // ファイルの操作。コンテナの中のプログラムを 1 本だけ打ち（最初の要求のときに打つ）、要求の番号（channel）で答えを返す。
    // 中身は運び方が暗号化して送り、ログには理由のコードだけを書く
    let files: { readonly exec: Promise<EditorExec>; readonly waiting: Set<number> } | null = null;
    const fileReply = (id: number, reply: EditorFileReply | Record<string, unknown>): void => {
      if (!closed) send({ channel: id, kind: RELAY_KINDS.files, data: new TextEncoder().encode(JSON.stringify(reply)) });
    };
    const filesLink = (): { readonly exec: Promise<EditorExec>; readonly waiting: Set<number> } => {
      if (files !== null) return files;
      const link = { exec: deps.exec(editorFilesArgs(deps.container(editor.session_id), editor.repository)), waiting: new Set<number>() };
      files = link;
      // 止まったら、待っている要求に失敗を返し、次の要求で打ち直す
      const fail = (reason: string): void => {
        if (files !== link) return;
        files = null;
        if (!closed) deps.log("editor_files_failed", { reason });
        for (const id of link.waiting) fileReply(id, { ok: false, error: "failed" });
        link.waiting.clear();
        link.exec.then(
          (exec) => exec.kill(),
          () => undefined,
        );
      };
      link.exec.then(
        ({ stream }) => {
          createInterface({ input: stream, crlfDelay: Infinity }).on("line", (line) => {
            let value: Record<string, unknown>;
            try {
              value = JSON.parse(line) as Record<string, unknown>;
            } catch {
              return;
            }
            const { id, ...reply } = value;
            if (typeof id === "number" && link.waiting.delete(id)) fileReply(id, reply);
            else if (id === undefined && reply["event"] === "changed") fileReply(EDITOR_FILE_EVENT_CHANNEL, reply);
          });
          stream.on("close", () => fail("closed"));
          stream.on("end", () => fail("closed"));
          stream.on("error", () => fail("stream"));
        },
        () => fail("spawn"),
      );
      return link;
    };
    const fileOp = (id: number, data: Uint8Array): void => {
      let request: ReturnType<typeof editorFileRequest>;
      try {
        request = editorFileRequest(JSON.parse(utf8(data)));
      } catch {
        request = null;
      }
      if (request === null || id === EDITOR_FILE_EVENT_CHANNEL) return fileReply(id, { ok: false, error: "invalid" });
      const link = filesLink();
      if (link.waiting.has(id) || link.waiting.size >= CHANNELS_MAX) return fileReply(id, { ok: false, error: "busy" });
      link.waiting.add(id);
      const line = `${JSON.stringify({ id, ...request })}\n`;
      link.exec.then(
        ({ stream }) => void stream.write(line),
        () => undefined,
      );
    };

    // 答えを返す項目の種類。上限で断るときも、答えの形で返す
    const answers = (kind: number): boolean => kind === RELAY_KINDS.httpRequest || kind === RELAY_KINDS.openFile;

    const onItems = (items: RelayItem[]): void => {
      for (const item of items) {
        const channel = channels.get(item.channel);
        if (item.kind === RELAY_KINDS.close) dropChannel(item.channel, false);
        else if (item.kind === RELAY_KINDS.text || item.kind === RELAY_KINDS.binary) {
          const binary = item.kind === RELAY_KINDS.binary;
          const data = Buffer.from(item.data);
          if (channel?.socket?.readyState === WebSocket.OPEN) channel.socket.send(data, { binary });
          else channel?.queue.push({ data, binary });
        } else if (item.kind === RELAY_KINDS.files) fileOp(item.channel, item.data);
        else if (channel !== undefined) continue;
        else if (channels.size >= CHANNELS_MAX) send({ channel: item.channel, kind: answers(item.kind) ? RELAY_KINDS.httpResponse : RELAY_KINDS.close, data: answers(item.kind) ? encodeHttp({ status: 503, headers: {} }, new Uint8Array()) : new Uint8Array() });
        else if (item.kind === RELAY_KINDS.open) {
          const path = utf8(item.data);
          if (isPath(path)) openSocket(item.channel, path);
          else send({ channel: item.channel, kind: RELAY_KINDS.close, data: new Uint8Array() });
        } else if (item.kind === RELAY_KINDS.httpRequest) httpRequest(item.channel, item.data);
        else if (item.kind === RELAY_KINDS.openFile) openFile(item.channel, item.data);
      }
    };

    const endpoint: RelayEndpoint = await createRelayEndpoint("runtime", { send: (text) => (socket?.readyState === WebSocket.OPEN ? socket.send(text) : undefined) }, onItems, deps.relayOptions);
    const close = (): void => {
      if (closed) return;
      closed = true;
      for (const id of [...channels.keys()]) dropChannel(id, false);
      files?.exec.then(
        (exec) => exec.kill(),
        () => undefined,
      );
      files = null;
      endpoint.close();
      socket?.terminate();
      links.delete(editor.editor_id);
    };
    links.set(editor.editor_id, { sessionId: editor.session_id, close });
    socket = connect(editor.relay_url, editor.ticket);
    socket.on("open", () => {
      deps.log("editor_linked");
      endpoint.start();
      applyReadonly(editor.session_id);
    });
    socket.on("message", (data: Buffer) => {
      endpoint.receive(data.toString("utf8")).catch((error: unknown) => {
        // 鍵の食い違いと改ざんは、接続の誤り。中身は書かない
        deps.log("editor_relay_error", { reason: error instanceof RelayProtocolError ? "protocol" : "error" });
        close();
      });
    });
    socket.on("unexpected-response", (_req, res) => {
      deps.log("editor_refused", { status: res.statusCode });
      close();
    });
    socket.on("error", () => undefined);
    // 自分の接続が切れたら（中継が相手の切断・期限・閉じる操作で切った）、そのエディターの docker exec をすべて止める
    socket.on("close", () => {
      deps.log("editor_unlinked");
      close();
    });
  };

  return {
    accept(editors) {
      for (const editor of editors) {
        // 鍵を作る間（つなぐ前）に同じエディターを受けても、2 本目はつながない
        if (links.has(editor.editor_id) || starting.has(editor.editor_id)) continue;
        starting.add(editor.editor_id);
        start(editor)
          .catch(() => deps.log("editor_relay_error", { reason: "start" }))
          .finally(() => starting.delete(editor.editor_id));
      }
    },
    follow(next) {
      for (const [sessionId, state] of next) states.set(sessionId, state);
      for (const sessionId of new Set([...links.values()].map((link) => link.sessionId))) applyReadonly(sessionId);
    },
    size: () => links.size,
    closeAll() {
      for (const link of [...links.values()]) link.close();
    },
  };
}
