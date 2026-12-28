import type { Duplex } from "node:stream";
import type { SessionEditorInstruction } from "@nd-factory/contracts/machine-endpoint";
import { type CarryListReply, carryListRequest } from "@nd-factory/contracts/session-carry";
import { EDITOR_FILE_EVENT_CHANNEL, type EditorFileError } from "@nd-factory/core/editor-files";
import { RELAY_KINDS, type RelayItem } from "@nd-factory/core/editor-relay";
import { openRelayLink, type RelayLink, type RelayLinkDeps } from "./relay-link.ts";
import type { CarryOmittedFrom } from "./session-carry-omitted.ts";
import type { SessionLink, SessionLinks } from "./session-links.ts";
import type { SessionTerminals } from "./session-terminals.ts";

// セッションのエディター（docs/nd-factory/detail/session-editor.md の「開くまでの流れ」「中継の運び方」）の、nd ランタイムの本体の側。
// 指示で受けたエディターごとに中継へ 1 本つなぎ（relay-link.ts）、ファイルの操作は、エディターの接続ごとにセッションのつなぎ（session-links.ts）を 1 本だけ開いて運ぶ。
// 中身を読むのは、つなぎの仕事（session-jobs/line-links.ts）と、コンテナの中の editor-files.ts である。
// ターミナルパネル（terminal-panel.md）の入出力も同じ 1 本に載せ、session-terminals.ts へ渡す

/** 開いたままの docker exec -i。stream は、コンテナの中のコマンドの標準入出力 */
export type EditorExec = { readonly stream: Duplex; kill(): void };

export type EditorLinkDeps = RelayLinkDeps & {
  /** セッションのコンテナの中のプログラムとシェルへのつなぎ */
  readonly links: SessionLinks;
  /** セッションの、引き継がなかったものの一覧。投げない。from は、受け取ったコピーの一覧（received）か、移動済みのセッションの元の PC に残した一覧（left）か */
  readonly omitted: (sessionId: string, from: CarryOmittedFrom) => Promise<CarryListReply>;
  /** ターミナルパネルのシェル。中継が切れても残るので、つなぎの外で持つ */
  readonly terminals: SessionTerminals;
};

type FilesLink = { readonly link: Promise<SessionLink>; readonly waiting: Set<number> };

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
    let relay: RelayLink | null = null;
    const terminals = deps.terminals.connect(editor, {
      send: (channel, data) => send(channel, RELAY_KINDS.terminal, data),
      busy: () => relay?.busy() === true,
    });

    // ファイルの操作。コンテナの中のプログラムを 1 本だけ開き（中継へつなぐのと並べて開く）、要求の番号（channel）で答えを返す。
    // 中身は開かずに運び、ログには理由のコードだけを書く
    let files: FilesLink | null = null;
    const send = (channel: number, kind: number, data: Uint8Array): void => relay?.send({ channel, kind, data });
    const refuse = (channel: number, error: EditorFileError): void => send(channel, RELAY_KINDS.files, new TextEncoder().encode(JSON.stringify({ ok: false, error })));
    const openFiles = (): FilesLink => {
      if (files !== null) return files;
      const waiting = new Set<number>();
      // 終わったら、待っている要求に失敗を返し、次の要求で開き直す
      const over = (reason: "spawn" | "closed" | "lost"): void => {
        if (files !== made) return;
        files = null;
        deps.log("editor_files_failed", { reason });
        for (const id of waiting) refuse(id, "failed");
        void made.link.then((link) => link.close()).catch(() => undefined);
        // 見張っていたファイルを、次の要求まで気づかずに失わない。フロントが新しいチケットでつなぎ直し、読み直す
        if (reason === "lost") relay?.close();
      };
      const made: FilesLink = {
        waiting,
        link: deps.links.open(
          { kind: "files", session_id: editor.session_id, repository: editor.repository },
          {
            // 待っている要求の答えと、変わった知らせだけを運ぶ
            onItem: ({ channel, data }) => {
              if (waiting.delete(channel) || channel === EDITOR_FILE_EVENT_CHANNEL) send(channel, RELAY_KINDS.files, data);
            },
            onEnd: ({ lost }) => over(lost ? "lost" : "closed"),
          },
        ),
      };
      files = made;
      made.link.catch(() => over("spawn"));
      return made;
    };
    const stopFiles = (): void => {
      void files?.link.then((link) => link.close()).catch(() => undefined);
      files = null;
    };
    const fileOp = (id: number, data: Uint8Array): void => {
      const { link, waiting } = openFiles();
      if (waiting.has(id) || waiting.size >= WAITING_MAX) return refuse(id, "busy");
      waiting.add(id);
      link.then(
        (opened) => {
          if (!opened.send(id, data) && waiting.delete(id)) refuse(id, "too_large");
        },
        () => undefined,
      );
    };

    // 引き継がなかったものの一覧。要求にセッションを書かせず、この接続を開いたセッションの一覧だけを答える
    const carryOp = async (channel: number, data: Uint8Array): Promise<void> => {
      const reply: CarryListReply = carryListRequest.safeParse(parseJson(data)).success ? await deps.omitted(editor.session_id, editor.carry_only === true ? "left" : "received") : { ok: false, error: "failed" };
      send(channel, RELAY_KINDS.carry, new TextEncoder().encode(JSON.stringify(reply)));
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
    if (editor.carry_only !== true) openFiles();
    relay = await openRelayLink(editor, deps, {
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
