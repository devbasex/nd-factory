import { createHash } from "node:crypto";
import { type CarryListReply, carryListRequest } from "@nd-factory/contracts/session-carry";
import { EDITOR_FILE_EVENT_CHANNEL, type EditorFileEntry, type EditorFileReply, type EditorRepository, editorFileRequest, type EditorFileRequest, renamedEditorPath } from "@nd-factory/core/editor-files";
import { createRelayEndpoint, RELAY_KINDS, type RelayEndpoint } from "@nd-factory/core/editor-relay";
import type { Page, WebSocketRoute } from "@playwright/test";
import type { FakeShells } from "./terminal-shell.ts";

// エディターの中継と、その先の nd ランタイムとコンテナの偽（e2e のエディターのパネル）。
// ブラウザーが中継へ開く WebSocket を受け、nd ランタイムの側として鍵を交わし、ファイルの操作に、手元の作り物の作業場所で答える。
// 書くのは、読んだときの要約値が今の中身と合うときだけ（本物と同じ）。AI の変更は change で真似て、変わった知らせを送る

export type FakeWorkspace = {
  /** 作業場所のファイル（作業場所からの相対の path と中身）。サブリポジトリのファイルは `/<owner>/<name>/` から書く */
  readonly files: Map<string, string>;
  /** 作業場所の根に出す、外を指すリンクの名前 */
  readonly outside: Set<string>;
  /** 受けた要求の並び */
  readonly requests: EditorFileRequest[];
  /** ブラウザーが中継へ開いた接続の数 */
  connections(): number;
  /** 次の書き込みを、ファイルには書くが答えを返さずに接続を切ることにする */
  dropNextWriteReply(): void;
  /** 今つながっている接続を切る */
  drop(): Promise<void>;
  /** AI がファイルを変えたことを真似る。見張っていれば、変わった知らせを送る */
  change(path: string, content: string): Promise<void>;
};

export const sha256 = (content: string): string => createHash("sha256").update(content).digest("hex");

/** フォルダー 1 つの中の、ファイルとフォルダー */
function entriesOf(files: Map<string, string>, folder: string): EditorFileEntry[] {
  const prefix = folder === "" ? "" : `${folder}/`;
  const kinds = new Map<string, EditorFileEntry["kind"]>();
  for (const path of files.keys()) {
    if (!path.startsWith(prefix) || (folder === "" && path.startsWith("/"))) continue;
    const [name, ...rest] = path.slice(prefix.length).split("/");
    kinds.set(name!, rest.length === 0 ? "file" : "directory");
  }
  return [...kinds].map(([name, kind]) => ({ name, kind }));
}

function answer(files: Map<string, string>, outside: Set<string>, request: EditorFileRequest): EditorFileReply {
  switch (request.op) {
    case "list":
      return { ok: true, entries: [...entriesOf(files, request.path), ...(request.path === "" ? [...outside].map((name) => ({ name, kind: "outside" as const })) : [])] };
    case "find":
      return { ok: true, paths: [...files.keys()].filter((path) => path.includes(request.query)) };
    case "grep":
      return { ok: true, matches: [...files].flatMap(([path, content]) => content.split("\n").flatMap((text, i) => (text.includes(request.query) ? [{ path, line: i + 1, text }] : []))) };
    case "read": {
      const content = files.get(request.path);
      return content === undefined ? { ok: false, error: "not_found" } : { ok: true, content, sha256: sha256(content) };
    }
    case "write": {
      const now = files.get(request.path);
      const current = now === undefined ? null : sha256(now);
      if (current !== request.base) return { ok: false, error: "conflict", sha256: current };
      files.set(request.path, request.content);
      return { ok: true, sha256: sha256(request.content) };
    }
    case "rename": {
      const content = files.get(request.path);
      const renamed = renamedEditorPath(request.path, request.name);
      if (content === undefined || renamed === null) return { ok: false, error: content === undefined ? "not_found" : "invalid" };
      if (files.has(renamed)) return { ok: false, error: "exists" };
      files.set(renamed, content);
      files.delete(request.path);
      return { ok: true };
    }
    case "watch":
      return { ok: true };
  }
}

/** relayUrl へ開く WebSocket を偽の中継で受ける。carry は、引き継がなかったものの一覧の答え、others はサブリポジトリ（渡さなければ、リポジトリが 1 つか、前の版の nd ランタイムと同じ答えになる）、shells はターミナルの要求に答えるシェル */
export async function serveEditorRelay(page: Page, relayUrl: string, files: Record<string, string>, carry: () => CarryListReply = () => ({ ok: false, error: "not_found" }), others: readonly EditorRepository[] = [], shells: FakeShells | null = null): Promise<FakeWorkspace> {
  const workspace = new Map(Object.entries(files));
  const outside = new Set<string>();
  const requests: EditorFileRequest[] = [];
  const watched = new Set<string>();
  const endpoints: RelayEndpoint[] = [];
  let last: WebSocketRoute | null = null;
  let connections = 0;
  let dropWriteReply = false;
  await page.routeWebSocket(relayUrl, (socket: WebSocketRoute) => {
    connections += 1;
    last = socket;
    // 鍵を作る間に届いた通は、作り終えてから受ける
    const early: string[] = [];
    let endpoint: RelayEndpoint | null = null;
    socket.onMessage((message) => {
      if (endpoint === null) early.push(String(message));
      else void endpoint.receive(String(message)).catch(() => undefined);
    });
    void createRelayEndpoint("runtime", { send: (text) => socket.send(text) }, (items) => {
      for (const item of items) {
        if (item.kind === RELAY_KINDS.carry && carryListRequest.safeParse(JSON.parse(new TextDecoder().decode(item.data))).success) {
          endpoint?.send({ channel: item.channel, kind: RELAY_KINDS.carry, data: new TextEncoder().encode(JSON.stringify(carry())) });
        }
        if (item.kind === RELAY_KINDS.terminal) shells?.receive(item.channel, item.data, (data) => endpoint?.send({ channel: item.channel, kind: RELAY_KINDS.terminal, data }));
        if (item.kind !== RELAY_KINDS.files) continue;
        const request = editorFileRequest(JSON.parse(new TextDecoder().decode(item.data)));
        if (request === null) continue;
        requests.push(request);
        if (request.op === "watch") {
          watched.clear();
          for (const path of request.paths) watched.add(path);
        }
        const answered = answer(workspace, outside, request);
        const reply = answered.ok && others.length > 0 ? { ...answered, others } : answered;
        if (request.op === "write" && dropWriteReply) {
          dropWriteReply = false;
          void socket.close();
          return;
        }
        endpoint?.send({ channel: item.channel, kind: RELAY_KINDS.files, data: new TextEncoder().encode(JSON.stringify(reply)) });
      }
    }).then(async (made) => {
      endpoint = made;
      endpoints.push(made);
      made.start();
      for (const text of early.splice(0)) await made.receive(text).catch(() => undefined);
    });
  });
  return {
    files: workspace,
    outside,
    requests,
    connections: () => connections,
    dropNextWriteReply() {
      dropWriteReply = true;
    },
    async drop() {
      await last?.close();
    },
    async change(path, content) {
      workspace.set(path, content);
      if (!watched.has(path)) return;
      const event = { event: "changed", path, sha256: sha256(content) };
      for (const endpoint of endpoints) {
        endpoint.send({ channel: EDITOR_FILE_EVENT_CHANNEL, kind: RELAY_KINDS.files, data: new TextEncoder().encode(JSON.stringify(event)) });
        await endpoint.flush();
      }
    },
  };
}
