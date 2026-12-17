import type { Logger } from "@nd-factory/core/log";
import { commandText } from "./subagent.ts";
import type { AssistantBlock, DisplayUnit, ImageRef, LineEntry, RawReason, TaskNoticeStatus, ToolResult } from "./types.ts";

// 行の項目の並びを、まとめ方の表（design-detail-frontend.md の「単位へのまとめ方」）のとおりに表示単位の並びにする。
// 行の形は読まず、classifyLine の行の項目だけを読む。同じ入力からは同じ並びを返す（毎回、持っている行の全体から作り直す）。
// どの行の項目もどれかの単位に入れ、捨てるのは重なった uuid の 2 回目だけにする

// サブエージェントを呼ぶツールの名前（前の版は Task）。描くときにサブエージェントのカードにする
const AGENT_TOOL_NAMES: ReadonlySet<string> = new Set(["Agent", "Task"]);

// サブエージェントを呼ぶ tool_use か（行の項目は普通の tool_use のままで、描くときにカードにする）
/** テストが使う @internal */
export function isAgentCall(block: AssistantBlock): boolean {
  return block.type === "tool_use" && AGENT_TOOL_NAMES.has(block.name);
}

// 組み立て中の単位。組み立ての間だけ中身を書き足し、返すときは読むだけの DisplayUnit として渡す
type Building =
  | { kind: "human"; key: string; at: string | null; text: string; images: ImageRef[]; fromScreen?: true; source: { lines: number[] } }
  | { kind: "command"; key: string; at: string | null; name: string; args: string; output: string | null; source: { lines: number[] } }
  | { kind: "assistant"; key: string; at: string | null; lastAt: string | null; model: string | null; outputTokens?: number; blocks: AssistantBlock[]; source: { lines: number[] } }
  | { kind: "tool_result"; key: string; at: string | null; result: ToolResult; source: { lines: number[] } }
  | { kind: "compact"; key: string; at: string | null; summary: string | null; source: { lines: number[] } }
  | { kind: "system"; key: string; at: string | null; level: "error" | "warning"; text: string; source: { lines: number[] } }
  | { kind: "task_notice"; key: string; at: string | null; status: TaskNoticeStatus; name: string; summary: string; body: string | null; source: { lines: number[] } }
  | { kind: "internal"; key: string; count: number; types: string[]; source: { lines: number[] } }
  | { kind: "sidechain"; key: string; agentId: string; entries: LineEntry[]; source: { lines: number[] } }
  | { kind: "raw"; key: string; reason: RawReason; type: string | null; text: string }
  | { kind: "file_switch"; key: string; rewritten: boolean }
  | { kind: "relay_switch"; key: string; at: string | null; handover: string | null; source: { lines: number[] } }
  | { kind: "relay_prompt"; key: string; at: string | null; text: string; source: { lines: number[] } }
  | { kind: "gap"; key: string; reason: "missing" | "paused" };

type AssistantBuilding = Extract<Building, { kind: "assistant" }>;

// 会話ログの ID の世代の番号を除いた部分（同じ会話ログの書き換えかを見分ける）
function fileBase(fileId: string, generation: number): string {
  const suffix = `-${generation}`;
  return fileId.endsWith(suffix) ? fileId.slice(0, -suffix.length) : fileId;
}

function addLine(source: { lines: number[] }, line: number): void {
  if (!source.lines.includes(line)) source.lines.push(line);
}

function finish(unit: Building): DisplayUnit {
  if (unit.kind !== "sidechain") return unit;
  const { entries, ...rest } = unit;
  return { ...rest, units: foldEntries(entries) };
}

export function foldEntries(entries: readonly LineEntry[]): readonly DisplayUnit[] {
  const units: Building[] = [];
  const seen = new Set<string>();
  const messages = new Map<string, AssistantBuilding>();
  const calls = new Map<string, { unit: AssistantBuilding; index: number }>();
  let previous: { fileId: string; generation: number } | null = null;

  // 引継ぎの文をまだ見つけていない、会話の切り替わり
  let opening: Extract<Building, { kind: "relay_switch" }> | null = null;

  const last = (): Building | undefined => units.at(-1);
  // 中継が送った文の印の後で、その文をまだ見つけていない
  let relayPrompt = false;
  /** 中継が送った文を、人の発言にしない。続きの会話への最初の指示は、引継ぎの文として区切りへ入れる。当たれば true */
  const takeRelayed = (entry: LineEntry, text: string): boolean => {
    if (opening !== null) {
      opening.handover = text;
      addLine(opening.source, entry.line);
    } else if (relayPrompt) {
      units.push({ kind: "relay_prompt", key: `L${entry.line}`, at: entry.at, text, source: { lines: [entry.line] } });
    } else return false;
    opening = null;
    relayPrompt = false;
    return true;
  };

  for (const entry of entries) {
    if (entry.uuid !== null) {
      // 重なったチャンクで同じ行が 2 回来たら、2 回目を捨てる
      if (seen.has(entry.uuid)) continue;
      seen.add(entry.uuid);
    }
    if (entry.opens) {
      opening = { kind: "relay_switch", key: `R${entry.line}`, at: entry.at, handover: null, source: { lines: [] } };
      units.push(opening);
    } else if (previous !== null && previous.fileId !== entry.fileId) {
      const rewritten = previous.generation !== entry.generation && fileBase(previous.fileId, previous.generation) === fileBase(entry.fileId, entry.generation);
      units.push({ kind: "file_switch", key: `S${entry.line}`, rewritten });
    }
    previous = { fileId: entry.fileId, generation: entry.generation };
    const key = `L${entry.line}`;

    switch (entry.kind) {
      case "raw":
        units.push({ kind: "raw", key, reason: entry.reason, type: entry.type, text: entry.text });
        break;
      case "gap":
        units.push({ kind: "gap", key: `G${entry.line}`, reason: entry.reason });
        break;
      case "sidechain": {
        const tail = last();
        if (tail?.kind === "sidechain" && tail.agentId === entry.agentId) {
          tail.entries.push(entry.inner);
          addLine(tail.source, entry.line);
        } else {
          units.push({ kind: "sidechain", key, agentId: entry.agentId, entries: [entry.inner], source: { lines: [entry.line] } });
        }
        break;
      }
      case "internal": {
        if (entry.relayPrompt) relayPrompt = true;
        const tail = last();
        if (tail?.kind === "internal") {
          tail.count += 1;
          if (!tail.types.includes(entry.type)) tail.types.push(entry.type);
          addLine(tail.source, entry.line);
        } else {
          units.push({ kind: "internal", key, count: 1, types: [entry.type], source: { lines: [entry.line] } });
        }
        break;
      }
      case "human":
        if (!entry.fromScreen && takeRelayed(entry, entry.text)) break;
        units.push({ kind: "human", key, at: entry.at, text: entry.text, images: [], ...(entry.fromScreen ? { fromScreen: true } : {}), source: { lines: [entry.line] } });
        break;
      case "command":
        if (takeRelayed(entry, commandText(entry))) break;
        units.push({ kind: "command", key, at: entry.at, name: entry.name, args: entry.args, output: null, source: { lines: [entry.line] } });
        break;
      case "command_output": {
        // 直前の（内部の行と知らない type の行を除いて最後の）コマンドの出力にする。直前がコマンドでなければ、名前の無い単独のコマンド
        const target = units.findLast((unit) => unit.kind !== "internal" && !(unit.kind === "raw" && unit.reason === "unknown_type"));
        if (target?.kind === "command" && target.output === null) {
          target.output = entry.text;
          addLine(target.source, entry.line);
        } else {
          units.push({ kind: "command", key, at: entry.at, name: "", args: "", output: entry.text, source: { lines: [entry.line] } });
        }
        break;
      }
      case "compact_boundary":
        units.push({ kind: "compact", key, at: entry.at, summary: null, source: { lines: [entry.line] } });
        break;
      case "compact_summary": {
        const tail = last();
        if (tail?.kind === "compact" && tail.summary === null) {
          tail.summary = entry.text;
          addLine(tail.source, entry.line);
        } else {
          units.push({ kind: "compact", key, at: entry.at, summary: entry.text, source: { lines: [entry.line] } });
        }
        break;
      }
      case "system":
        units.push({ kind: "system", key, at: entry.at, level: entry.level, text: entry.text, source: { lines: [entry.line] } });
        break;
      case "task_notice":
        units.push({ kind: "task_notice", key, at: entry.at, status: entry.status, name: entry.name, summary: entry.summary, body: entry.body, source: { lines: [entry.line] } });
        break;
      case "assistant_part": {
        opening = null;
        relayPrompt = false;
        // 同じ message.id の行は、最初に出た位置の単位へ行の順にブロックを足す（間に別の行が挟まっても同じ単位）
        let unit = messages.get(entry.messageId);
        if (unit === undefined) {
          unit = { kind: "assistant", key, at: entry.at, lastAt: entry.at, model: entry.model, blocks: [], source: { lines: [] } };
          messages.set(entry.messageId, unit);
          units.push(unit);
        }
        addLine(unit.source, entry.line);
        unit.lastAt = entry.at ?? unit.lastAt;
        // どの行にも応答の全体の数が書かれるので、足さずに置き換える
        if (entry.outputTokens !== undefined) unit.outputTokens = entry.outputTokens;
        for (const block of entry.blocks) {
          unit.blocks.push(block);
          if (block.type === "tool_use") calls.set(block.id, { unit, index: unit.blocks.length - 1 });
        }
        break;
      }
      case "user_blocks": {
        let lineHuman: Extract<Building, { kind: "human" }> | null = null;
        entry.parts.forEach((part, i) => {
          const partKey = i === 0 ? key : `${key}:${i}`;
          if (part.type === "text") {
            lineHuman = { kind: "human", key: partKey, at: entry.at, text: part.text, images: [], source: { lines: [entry.line] } };
            units.push(lineHuman);
          } else if (part.type === "image") {
            if (lineHuman === null) {
              lineHuman = { kind: "human", key: partKey, at: entry.at, text: "", images: [], source: { lines: [entry.line] } };
              units.push(lineHuman);
            }
            lineHuman.images.push(part.ref);
          } else if (part.type === "tool_result") {
            // 同じ tool_use_id の呼び出しのカードへ付ける。呼び出しが読んだ範囲に無ければ単独のツールの結果
            const call = calls.get(part.toolUseId);
            const block = call?.unit.blocks[call.index];
            if (call !== undefined && block?.type === "tool_use") {
              call.unit.blocks[call.index] = { ...block, result: part.result, resultAgentId: entry.resultAgentId };
              addLine(call.unit.source, entry.line);
            } else {
              units.push({ kind: "tool_result", key: partKey, at: entry.at, result: part.result, source: { lines: [entry.line] } });
            }
          } else {
            units.push({ kind: "raw", key: partKey, reason: "unknown_shape", type: "user", text: part.json });
          }
        });
        break;
      }
    }
  }
  return units.map(finish);
}

// 表示の形へ分けられない行（raw）があったことを、件数と理由と type の値だけで画面のログに出す。1 つの会話につき 1 回にするため、
// 会話ごとに 1 つ作る。元の行の文・ファイルのパス・ツールの入力は出さない（design-detail-frontend.md の「ログと記録の出力」）
export function createRawReporter(logger: Pick<Logger, "warn">): (units: readonly DisplayUnit[]) => void {
  let reported = false;
  return (units) => {
    if (reported) return;
    const reasons: Record<RawReason, number> = { bad_json: 0, unknown_shape: 0, unknown_type: 0 };
    const types = new Set<string>();
    const walk = (list: readonly DisplayUnit[]): void => {
      for (const unit of list) {
        if (unit.kind === "raw") {
          reasons[unit.reason] += 1;
          if (unit.type !== null) types.add(unit.type);
        } else if (unit.kind === "sidechain") {
          walk(unit.units);
        }
      }
    };
    walk(units);
    const count = reasons.bad_json + reasons.unknown_shape + reasons.unknown_type;
    if (count === 0) return;
    reported = true;
    logger.warn("会話ログに表示の形へ分けられない行がある", { raw_count: count, reasons, types: [...types] });
  };
}
