import { createInterface } from "node:readline";
import { browserEvent, browserReply } from "@nd-factory/contracts/browser-extension";
import { LINK_ITEM_MAX_BYTES, type SessionLinkItem, type SessionLinkTarget } from "@nd-factory/contracts/runtime-channel/editor";
import { BROWSER_EVENT_CHANNEL, isBrowserOperation } from "@nd-factory/core/browser-relay";
import { EDITOR_FILE_EVENT_CHANNEL, type EditorFileReply, editorFileRequest } from "@nd-factory/core/editor-files";
import { lineOf, type PortInputLine, portRequestLine } from "../browser-port.ts";
import { SCRIPT } from "../session-containers.ts";
import type { SessionJobsDeps } from "./area.ts";
import { type LinkOutput, type LinkWork, openCommand } from "./link-streams.ts";

// セッションのつなぎのうち、コンテナの中のプログラムと 1 行 1 つの JSON でやり取りするもの（エディターのファイルの操作・手元の Chrome の口）。
// セッションの中身を読むのはここで、本体は、中継の項目の中身を開かずに運ぶ

type Operate = SessionJobsDeps["operate"];
type TargetOf<K extends SessionLinkTarget["kind"]> = Extract<SessionLinkTarget, { kind: K }>;

const [SHELL, SESSION_SCRIPT] = SCRIPT;

/** 項目の中身の JSON を読む。JSON でなければ null */
function bodyOf(item: SessionLinkItem): unknown {
  try {
    return JSON.parse(Buffer.from(item.data, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

/** セッションのコンテナの session.sh の手順を起こし、行ごとに読む */
async function openLines(operate: Operate, session_id: string, args: readonly string[], out: LinkOutput, onLine: (line: string) => void): Promise<{ write(line: object): void; close(): Promise<void> }> {
  const command = await openCommand(operate, { session_id, command: SHELL, args: [SESSION_SCRIPT, ...args] });
  createInterface({ input: command.stream, crlfDelay: Infinity }).on("line", onLine);
  command.stream.once("end", () => out.end(null));
  return { write: (line) => void command.stream.write(`${JSON.stringify(line)}\n`), close: command.close };
}

/** ファイルの操作（一覧・読む・書く・名前の検索・中身の検索・変わった知らせ）。要求の番号で答えを返す */
export async function openFilesLink(operate: Operate, { session_id, repository }: TargetOf<"files">, out: LinkOutput): Promise<LinkWork> {
  const reply = (channel: number, body: EditorFileReply | Record<string, unknown>): void => {
    const data = Buffer.from(JSON.stringify(body));
    if (data.length > LINK_ITEM_MAX_BYTES) return reply(channel, { ok: false, error: "too_large" });
    out.push({ channel, data: data.toString("base64") });
  };
  const lines = await openLines(operate, session_id, ["editor-files", repository], out, (line) => {
    let value: Record<string, unknown> | null;
    try {
      value = JSON.parse(line) as Record<string, unknown> | null;
    } catch {
      return;
    }
    const { id, ...body } = value ?? {};
    if (typeof id === "number" && Number.isInteger(id) && id > EDITOR_FILE_EVENT_CHANNEL && id <= 0xffff_ffff) reply(id, body);
    else if (id === undefined && body["event"] === "changed") reply(EDITOR_FILE_EVENT_CHANNEL, body);
  });
  return {
    receive: (item) => {
      const request = editorFileRequest(bodyOf(item));
      if (request === null || item.channel === EDITOR_FILE_EVENT_CHANNEL) return reply(item.channel, { ok: false, error: "invalid" });
      lines.write({ id: item.channel, ...request });
    },
    close: lines.close,
  };
}

/** 手元の Chrome の口（browser-port.ts）。口の頼みを返し、拡張機能の答えと知らせを口へ渡す */
export async function openBrowserLink(operate: Operate, { session_id, connection_id }: TargetOf<"browser">, out: LinkOutput): Promise<LinkWork> {
  const lines = await openLines(operate, session_id, ["browser-port", connection_id], out, (line) => {
    const value = lineOf(line, portRequestLine);
    if (value === null) return;
    out.push({ channel: value.id, data: Buffer.from(JSON.stringify(value.request)).toString("base64"), ...(isBrowserOperation(value.request) ? { note: "operated" } : {}) });
  });
  const inputOf = (item: SessionLinkItem): PortInputLine | null => {
    if (item.channel === BROWSER_EVENT_CHANNEL) {
      const event = browserEvent.safeParse(bodyOf(item)).data;
      return event === undefined ? null : { event };
    }
    const reply = browserReply.safeParse(bodyOf(item)).data;
    return reply === undefined ? null : { id: item.channel, reply };
  };
  return {
    receive: (item) => {
      const input = inputOf(item);
      if (input !== null) lines.write(input);
    },
    close: lines.close,
  };
}
