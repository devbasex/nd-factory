import { isWakeLine, readHookContext, readHookNotice, type SentText } from "@nd-factory/contracts/hook-notice";
import { isRelayPromptMark } from "@nd-factory/contracts/relay-prompt";
import { readSecretsNotice } from "@nd-factory/contracts/secrets-notice";
import type { AssistantBlock, ImageRef, LineEntry, SourceLine, TaskNoticeStatus, ToolResult, ToolResultPart, UserPart } from "./types.ts";

// 1 行を写しの表（design-detail-frontend.md の「行の種類ごとの写しの表」）で 1 つの行の項目に分ける。前後の行を見ない。
// 形が変わったときに直す場所はこの表だけにする（決定 4）。どの文も元の行の値をそのまま持ち、切り詰め・置き換え・伏せ字をしない
// （受け入れ条件 7・決定 219）。知らない形は raw で元の行のまま出し、投げない

// message を持たない内部の行の種類（確認した Claude Code 2.1 系の見本の行で足し引きする。表に無い新しい type は raw（unknown_type）で畳んで出る）
const INTERNAL_TYPES: ReadonlySet<string> = new Set([
  "attachment",
  "summary",
  "last-prompt",
  "queue-operation",
  "file-history-snapshot",
  "file-history-delta",
  "ai-title",
  "custom-title",
  "agent-name",
  "mode",
  "permission-mode",
  "cost-state",
  "tools-used",
  "pr-link",
  "session-owner",
  "continued-in",
  "derived-from",
  "relocated",
  "worktree-state",
  "data-flow-records",
  "atis-latch",
  "bridge-session",
  "call-started",
]);
const INTERNAL_TYPE_PREFIX = "api-request";

// コマンドの行。スキルは command-message が先、組み込みのコマンドは command-name が先に来る。引数の無い行には command-args が無いことがある。
// 印だけでできた行に限り、人が文の中に印を書いた発言は当てない
const COMMAND_LINE =
  /^(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>([^<]+)<\/command-name>\s*(?:<command-message>[^<]*<\/command-message>\s*)?(?:<command-args>([\s\S]*)<\/command-args>\s*)?$/;
const COMMAND_STDOUT = "local-command-stdout";

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

// 印の中の文を切り出す。印は文字列として探すだけで、HTML として読まない。閉じる印が無ければ後ろの全部
function tagBody(text: string, tag: string): string | null {
  const open = `<${tag}>`;
  const at = text.indexOf(open);
  if (at === -1) return null;
  const from = at + open.length;
  const close = text.indexOf(`</${tag}>`, from);
  return close === -1 ? text.slice(from) : text.slice(from, close);
}

// フロントから送った文と、エージェントが組んだ文の行。エージェントの文は人の印を付けず、出所を持たせる。シークレットを渡した知らせは発言にしない
function sentEntry({ text, agent }: SentText, base: Base): LineEntry {
  if (agent === undefined) return { ...base, kind: "human", text, fromScreen: true };
  const notice = agent.origin === "secrets_given" ? readSecretsNotice(text) : null;
  return notice === null ? { ...base, kind: "human", text, agent } : { ...base, kind: "secrets_notice", text, ...notice };
}

// hook の知らせの行を、フロントから送った文だけの行にする。
// 印の無い知らせは人の発言でないので内部の行。知らせでなければ null
function hookNotice(content: string, base: Base): LineEntry | null {
  const notice = readHookNotice(content);
  if (notice === null) return null;
  if (notice.text === null) return { ...base, kind: "internal", type: "user" };
  return sentEntry({ ...notice, text: notice.text }, base);
}

const TASK_NOTICE = "task-notification";
// 通知の status の語。表に無い語と、status の無い通知は途中の知らせ（progress）にする
const TASK_STATUSES: ReadonlyMap<string | null, TaskNoticeStatus> = new Map([
  ["completed", "done"],
  ["failed", "failed"],
  ["stopped", "stopped"],
  ["killed", "stopped"],
]);

// 裏の作業の行か。行の origin を先に見る。origin の無い古い行は、通知だけでできた文（後ろは Claude Code の案内だけ）に限る。
// 古い行では、人が通知だけを貼り付けた発言と見分けられず、知らせになる
function isTaskNotice(content: string, origin: string | null): boolean {
  if (origin !== null) return origin === TASK_NOTICE;
  if (!/^<task-notification>\s*<[a-z]/.test(content)) return false;
  const close = `</${TASK_NOTICE}>`;
  const end = content.lastIndexOf(close);
  const rest = end === -1 ? "" : content.slice(end + close.length).trim();
  return rest === "" || rest.startsWith("<system-reminder>");
}

// 通知の項目の文。Claude Code は値の中の < > & を文字の参照に直して書くので戻す。閉じる印が無ければ、次の印の前まで
function noticeField(text: string, tag: string): string | null {
  const body = tagBody(text, tag);
  if (body === null) return null;
  const closed = text.includes(`</${tag}>`) ? body : body.replace(/<\/?[a-z][\w-]*>[\s\S]*$/, "");
  const value = closed.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&").trim();
  return value === "" ? null : value;
}

// ID・ファイルのパス・usage・note と、知らない印の中身は持たない（元の行を開けば読める）
function taskNotice(content: string, base: Base): LineEntry {
  const status = TASK_STATUSES.get(noticeField(content, "status")) ?? "progress";
  const summary = noticeField(content, "summary") ?? "";
  // 終わりの知らせの summary は「Background command "名前" completed (exit code 0)」の形。終わり方は status で出すので、名前だけにする
  const quoted = status === "progress" ? undefined : /"([\s\S]+)"/.exec(summary)?.[1];
  return { ...base, kind: "task_notice", status, name: quoted ?? summary, summary, body: noticeField(content, "result") ?? noticeField(content, "event") };
}

// base64 の文字数から、元のバイト数を出す
function base64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

function imageRef(block: Json, line: number, path: readonly number[]): ImageRef | null {
  const source = block["source"];
  if (!isObject(source)) return null;
  const data = str(source["data"]);
  const mediaType = str(source["media_type"]);
  if (data === null || mediaType === null) return null;
  return { line, path, mediaType, bytes: base64Bytes(data) };
}

function rawJson(block: unknown): string {
  return JSON.stringify(block) ?? "null";
}

function toolResult(block: Json, line: number, path: readonly number[]): ToolResult {
  const content = block["content"];
  const isError = block["is_error"] === true;
  if (typeof content === "string") return { isError, parts: [{ type: "text", text: content }] };
  if (!Array.isArray(content)) return { isError, parts: content === undefined ? [] : [{ type: "raw_block", json: rawJson(content) }] };
  const parts = content.map((part: unknown, i): ToolResultPart => {
    if (isObject(part) && part["type"] === "text" && typeof part["text"] === "string") return { type: "text", text: part["text"] };
    if (isObject(part) && part["type"] === "image") {
      const ref = imageRef(part, line, [...path, i]);
      if (ref !== null) return { type: "image", ref };
    }
    return { type: "raw_block", json: rawJson(part) };
  });
  return { isError, parts };
}

function userParts(content: readonly unknown[], line: number): UserPart[] {
  return content.map((block, i): UserPart => {
    if (isObject(block)) {
      if (block["type"] === "text" && typeof block["text"] === "string") return { type: "text", text: block["text"] };
      if (block["type"] === "image") {
        const ref = imageRef(block, line, [i]);
        if (ref !== null) return { type: "image", ref };
      }
      if (block["type"] === "tool_result" && typeof block["tool_use_id"] === "string") {
        return { type: "tool_result", toolUseId: block["tool_use_id"], result: toolResult(block, line, [i]) };
      }
    }
    return { type: "raw_block", json: rawJson(block) };
  });
}

function assistantBlocks(content: readonly unknown[]): AssistantBlock[] {
  return content.map((block): AssistantBlock => {
    if (isObject(block)) {
      if (block["type"] === "text" && typeof block["text"] === "string") return { type: "text", text: block["text"] };
      if (block["type"] === "thinking" && typeof block["thinking"] === "string") return { type: "thinking", text: block["thinking"] };
      if (block["type"] === "tool_use" && typeof block["id"] === "string" && typeof block["name"] === "string") {
        return { type: "tool_use", id: block["id"], name: block["name"], input: block["input"], result: null, resultAgentId: null };
      }
    }
    return { type: "raw_block", json: rawJson(block) };
  });
}

type Base = Pick<LineEntry, "line" | "seq" | "fileId" | "generation" | "opens" | "uuid" | "at">;

// 中身が文だけの user の行。スラッシュコマンドとその出力・hook の知らせ・背景の処理の知らせ・人の発言に分ける
function classifyUserText(content: string, obj: Json, base: Base): LineEntry {
  const command = COMMAND_LINE.exec(content);
  if (command !== null) return { ...base, kind: "command", name: command[1] ?? "", args: command[2] ?? "" };
  if (content.startsWith(`<${COMMAND_STDOUT}>`)) return { ...base, kind: "command_output", text: tagBody(content, COMMAND_STDOUT) ?? "" };
  if (isWakeLine(content)) return { ...base, kind: "wake" };
  const origin = isObject(obj["origin"]) ? str(obj["origin"]["kind"]) : null;
  // 人が打った行は、通知や hook の知らせを貼り付けた文でも、そのまま人の発言にする
  const hook = origin === null || origin === TASK_NOTICE ? hookNotice(content, base) : null;
  if (hook !== null) return hook;
  return isTaskNotice(content, origin) ? taskNotice(content, base) : { ...base, kind: "human", text: content };
}

// classifyUser と classifyAssistant は、知らない形の行なら null を返す
function classifyUser(obj: Json, base: Base): LineEntry | null {
  const message = obj["message"];
  if (!isObject(message)) return null;
  const content = message["content"];
  if (obj["isCompactSummary"] === true) {
    return typeof content === "string" ? { ...base, kind: "compact_summary", text: content } : null;
  }
  if (obj["isMeta"] === true) return { ...base, kind: "internal", type: "user" };
  if (typeof content === "string") return classifyUserText(content, obj, base);
  if (!Array.isArray(content)) return null;
  const result = obj["toolUseResult"];
  const resultAgentId = isObject(result) ? str(result["agentId"]) : null;
  return { ...base, kind: "user_blocks", parts: userParts(content, base.line), resultAgentId };
}

function classifyAssistant(obj: Json, base: Base): LineEntry | null {
  const message = obj["message"];
  if (!isObject(message) || !Array.isArray(message["content"])) return null;
  const blocks = assistantBlocks(message["content"]);
  if (obj["isApiErrorMessage"] === true) {
    const texts = blocks.flatMap((block) => (block.type === "text" ? [block.text] : []));
    return { ...base, kind: "system", level: "error", text: texts.join("\n") };
  }
  const messageId = str(message["id"]);
  if (messageId === null) return null;
  const usage = message["usage"];
  const tokens = isObject(usage) ? usage["output_tokens"] : undefined;
  return { ...base, kind: "assistant_part", messageId, model: str(message["model"]), ...(typeof tokens === "number" ? { outputTokens: tokens } : {}), blocks };
}

function classifySystem(obj: Json, base: Base): LineEntry {
  if (obj["subtype"] === "compact_boundary") {
    const meta = obj["compactMetadata"];
    const preTokens = isObject(meta) && typeof meta["preTokens"] === "number" ? meta["preTokens"] : null;
    return { ...base, kind: "compact_boundary", preTokens };
  }
  const level = obj["level"];
  if (level === "error" || level === "warning") {
    const content = obj["content"];
    return { ...base, kind: "system", level, text: typeof content === "string" ? content : rawJson(content ?? null) };
  }
  return { ...base, kind: "internal", type: "system" };
}

// 行の type ごとの分け方。isSidechain を見ない（サブエージェントの行の中身もこの分け方で分ける）
function classifyObject(obj: Json, text: string, base: Base): LineEntry {
  const type = str(obj["type"]);
  const unknown: LineEntry = { ...base, kind: "raw", reason: "unknown_shape", type, text };
  if (type === "user") return classifyUser(obj, base) ?? unknown;
  if (type === "assistant") return classifyAssistant(obj, base) ?? unknown;
  if (type === "system") return classifySystem(obj, base);
  if (type === "attachment" && isRelayPromptMark(obj["attachment"])) return { ...base, kind: "internal", type, relayPrompt: true };
  const sent = type === "attachment" ? readHookContext(obj["attachment"]) : null;
  if (sent !== null) return sentEntry(sent, base);
  if (type !== null && (INTERNAL_TYPES.has(type) || type.startsWith(INTERNAL_TYPE_PREFIX))) return { ...base, kind: "internal", type };
  return { ...base, kind: "raw", reason: "unknown_type", type, text };
}

export function classifyLine(line: SourceLine): LineEntry {
  const position = { line: line.line, seq: line.seq, fileId: line.fileId, generation: line.generation, ...(line.opens ? { opens: line.opens } : {}) };
  if (!("text" in line)) return { ...position, uuid: null, at: null, kind: "gap", reason: line.reason };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.text);
  } catch {
    return { ...position, uuid: null, at: null, kind: "raw", reason: "bad_json", type: null, text: line.text };
  }
  if (!isObject(parsed)) return { ...position, uuid: null, at: null, kind: "raw", reason: "unknown_shape", type: null, text: line.text };
  const base: Base = { ...position, uuid: str(parsed["uuid"]), at: str(parsed["timestamp"]) };
  if (parsed["isSidechain"] === true) {
    return { ...base, kind: "sidechain", agentId: str(parsed["agentId"]) ?? "", inner: classifyObject(parsed, line.text, base) };
  }
  return classifyObject(parsed, line.text, base);
}
