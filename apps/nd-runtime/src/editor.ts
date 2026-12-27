import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import type { SessionEditorInstruction } from "@nd-factory/contracts/machine-endpoint";
import { type CarryListReply, carryListRequest } from "@nd-factory/contracts/session-carry";
import { EDITOR_FILE_EVENT_CHANNEL, type EditorFileReply, editorFileRequest } from "@nd-factory/core/editor-files";
import { RELAY_KINDS, type RelayItem } from "@nd-factory/core/editor-relay";
import { openRelayLink, type RelayLinkDeps } from "./relay-link.ts";
import type { CarryOmittedFrom } from "./session-carry-omitted.ts";
import { SCRIPT } from "./session-containers.ts";
import type { SessionTerminals } from "./session-terminals.ts";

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
// 指示で受けたエディターごとに中継へ 1 本つなぎ（relay-link.ts）、ファイルの操作は、エディターの接続ごとに docker exec -i を 1 本だけ打って運ぶ。
// ターミナルパネル（terminal-panel.md）の入出力も同じ 1 本に載せ、session-terminals.ts へ渡す

/** エディターの接続 1 本（docker exec -i）。stream は、コンテナの中の editor-files の標準入出力 */
export type EditorExec = { readonly stream: Duplex; kill(): void };

export type EditorLinkDeps = RelayLinkDeps & {
  /** docker exec -i を打つ。args は editorFilesArgs の値。打てなければ投げる */
  readonly exec: (args: readonly string[]) => Promise<EditorExec>;
  /** セッションのコンテナの名前 */
  readonly container: (sessionId: string) => string;
  /** セッションの、引き継がなかったものの一覧。投げない。from は、受け取ったコピーの一覧（received）か、移動済みのセッションの元の PC に残した一覧（left）か */
  readonly omitted: (sessionId: string, from: CarryOmittedFrom) => Promise<CarryListReply>;
  /** ターミナルパネルのシェル。中継が切れても残るので、つなぎの外で持つ */
  readonly terminals: SessionTerminals;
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

/** 項目の中身の JSON を読む。JSON でなければ null */
function parseJson(data: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(data));
  } catch {
    return null;
  }
}

export function createEditorLinks(deps: EditorLinkDeps): EditorLinks {
  const links = new Map<string, { close(): void }>();
  const starting = new Set<string>();

  const start = async (editor: SessionEditorInstruction): Promise<void> => {
    let closed = false;
    const terminals = deps.terminals.connect(editor, {
      send: (channel, data) => relay.send({ channel, kind: RELAY_KINDS.terminal, data }),
      busy: () => relay.busy(),
    });

    // ファイルの操作。コンテナの中のプログラムを 1 本だけ打ち（中継へつなぐのと並べて打つ）、要求の番号（channel）で答えを返す。
    // 中身は運び方が暗号化して送り、ログには理由のコードだけを書く
    let files: { readonly exec: Promise<EditorExec>; readonly waiting: Set<number> } | null = null;
    const fileReply = (id: number, reply: EditorFileReply | Record<string, unknown>): void => {
      relay.send({ channel: id, kind: RELAY_KINDS.files, data: new TextEncoder().encode(JSON.stringify(reply)) });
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
    const stopFiles = (): void => {
      closed = true;
      files?.exec.then(
        (exec) => exec.kill(),
        () => undefined,
      );
      files = null;
    };
    const fileOp = (id: number, data: Uint8Array): void => {
      const request = editorFileRequest(parseJson(data));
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

    // 引き継がなかったものの一覧。要求にセッションを書かせず、この接続を開いたセッションの一覧だけを答える
    const carryOp = async (channel: number, data: Uint8Array): Promise<void> => {
      const reply: CarryListReply = carryListRequest.safeParse(parseJson(data)).success ? await deps.omitted(editor.session_id, editor.carry_only === true ? "left" : "received") : { ok: false, error: "failed" };
      relay.send({ channel, kind: RELAY_KINDS.carry, data: new TextEncoder().encode(JSON.stringify(reply)) });
    };

    // 知らない種類の項目（前の版のフロントが送る VS Code の通信など）と、一覧だけの接続（carry_only）に来たファイルの操作とターミナルは捨てる
    const onItems = (items: RelayItem[]): void => {
      for (const item of items) {
        if (item.kind === RELAY_KINDS.carry) void carryOp(item.channel, item.data);
        else if (editor.carry_only === true) continue;
        else if (item.kind === RELAY_KINDS.files) fileOp(item.channel, item.data);
        else if (item.kind === RELAY_KINDS.terminal) terminals.receive(item.channel, item.data);
      }
    };

    // 起動の間も、中継へのつなぎと鍵の交換を進める。つながってから打つと、ツリーが出るまでがその分だけ延びる
    if (editor.carry_only !== true) filesLink();
    const relay = await openRelayLink(editor, deps, {
      name: "editor",
      onItems,
      onClosed: () => {
        stopFiles();
        terminals.disconnect();
        links.delete(editor.editor_id);
      },
    }).catch((error: unknown) => {
      stopFiles();
      throw error;
    });
    links.set(editor.editor_id, relay);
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
