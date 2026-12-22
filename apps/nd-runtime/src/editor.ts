import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import type { SessionEditorInstruction } from "@nd-factory/contracts/machine-endpoint";
import { EDITOR_FILE_EVENT_CHANNEL, type EditorFileReply, editorFileRequest } from "@nd-factory/core/editor-files";
import { createRelayEndpoint, EDITOR_TICKET_HEADER, RELAY_KINDS, RelayProtocolError, type RelayEndpoint, type RelayEndpointOptions, type RelayItem } from "@nd-factory/core/editor-relay";
import WebSocket from "ws";
import { SCRIPT } from "./session-containers.ts";

// セッションのエディター（docs/nd-factory/detail/session-editor.md）の、nd ランタイムの側。docker の引数を組むことと、中継へのつなぎを持つ。
// コンテナの中のファイルの操作は editor-files.ts にある

/**
 * ファイルの操作（一覧・読む・書く・名前の検索・中身の検索・変わった知らせ）の docker の引数。エディターの接続ごとに 1 本だけ打ち、
 * 標準入出力でコンテナの中の nd ランタイムの editor-files と 1 行 1 つの JSON をやり取りする
 */
export function editorFilesArgs(container: string, repository: string): string[] {
  return ["exec", "--interactive", container, ...SCRIPT, "editor-files", repository];
}

// ---- 中継へのつなぎ（docs/nd-factory/detail/session-editor.md の「開くまでの流れ」「中継の運び方」） ----
// 指示で受けたエディターごとに、起こす合図の WebSocket とは別に中継へ 1 本つなぐ（登録の token を使わないので、要求を 1 本ずつ送る列に入れない）。
// ファイルの操作は、エディターの接続ごとに docker exec -i を 1 本だけ打って運ぶ。
// 中身は運び方（packages/core の editor-relay）が暗号化するので、中継には暗号文しか見えない。
// チケット・通の中身・接続の ID はログに出さない。ログは出来事と理由のコードだけにする

/** エディターの接続 1 本（docker exec -i）。stream は、コンテナの中の editor-files の標準入出力 */
export type EditorExec = { readonly stream: Duplex; kill(): void };

export type EditorLinkDeps = {
  /** 中継へつなぐ。既定は ws で、チケットはヘッダーに載せ、Origin を送らない */
  readonly connect?: (url: string, ticket: string) => WebSocket;
  /** docker exec -i を打つ。args は editorFilesArgs の値。打てなければ投げる */
  readonly exec: (args: readonly string[]) => Promise<EditorExec>;
  /** セッションのコンテナの名前 */
  readonly container: (sessionId: string) => string;
  readonly log: (kind: string, fields?: Record<string, unknown>) => void;
  readonly relayOptions?: RelayEndpointOptions;
};

export type EditorLinks = {
  /** 指示で受けたエディターへつなぐ。もうつないでいるエディターは受けない */
  accept(editors: readonly SessionEditorInstruction[]): void;
  /** つないでいるエディターの数 */
  size(): number;
  /** すべて切る（止めるとき） */
  closeAll(): void;
};

/** 1 つのエディターで同時に答えを待つファイルの操作の上限。超えた分は busy で断る */
const WAITING_MAX = 64;

const defaultConnect = (url: string, ticket: string): WebSocket => new WebSocket(url, { headers: { [EDITOR_TICKET_HEADER]: ticket }, perMessageDeflate: false });

const utf8 = (data: Uint8Array): string => new TextDecoder().decode(data);

export function createEditorLinks(deps: EditorLinkDeps): EditorLinks {
  const connect = deps.connect ?? defaultConnect;
  const links = new Map<string, { close(): void }>();
  const starting = new Set<string>();

  const start = async (editor: SessionEditorInstruction): Promise<void> => {
    let socket: WebSocket | null = null;
    let closed = false;

    // ファイルの操作。コンテナの中のプログラムを 1 本だけ打ち（最初の要求のときに打つ）、要求の番号（channel）で答えを返す。
    // 中身は運び方が暗号化して送り、ログには理由のコードだけを書く
    let files: { readonly exec: Promise<EditorExec>; readonly waiting: Set<number> } | null = null;
    const fileReply = (id: number, reply: EditorFileReply | Record<string, unknown>): void => {
      if (!closed) endpoint.send({ channel: id, kind: RELAY_KINDS.files, data: new TextEncoder().encode(JSON.stringify(reply)) });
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
      if (link.waiting.has(id) || link.waiting.size >= WAITING_MAX) return fileReply(id, { ok: false, error: "busy" });
      link.waiting.add(id);
      const line = `${JSON.stringify({ id, ...request })}\n`;
      link.exec.then(
        ({ stream }) => void stream.write(line),
        () => undefined,
      );
    };

    // 知らない種類の項目（前の版のフロントが送る VS Code の通信など）は捨てる
    const onItems = (items: RelayItem[]): void => {
      for (const item of items) if (item.kind === RELAY_KINDS.files) fileOp(item.channel, item.data);
    };

    const endpoint: RelayEndpoint = await createRelayEndpoint("runtime", { send: (text) => (socket?.readyState === WebSocket.OPEN ? socket.send(text) : undefined) }, onItems, deps.relayOptions);
    const close = (): void => {
      if (closed) return;
      closed = true;
      files?.exec.then(
        (exec) => exec.kill(),
        () => undefined,
      );
      files = null;
      endpoint.close();
      socket?.terminate();
      links.delete(editor.editor_id);
    };
    links.set(editor.editor_id, { close });
    socket = connect(editor.relay_url, editor.ticket);
    socket.on("open", () => {
      deps.log("editor_linked");
      endpoint.start();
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
    // 自分の接続が切れたら（中継が相手の切断・期限・閉じる操作で切った）、そのエディターの docker exec を止める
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
    size: () => links.size,
    closeAll() {
      for (const link of [...links.values()]) link.close();
    },
  };
}
