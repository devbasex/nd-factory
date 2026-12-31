import { createHash } from "node:crypto";
import type { Connector } from "@nd-factory/contracts/connectors";
import type { ConnectorConnectionRow, ConnectorStoredTool } from "@nd-factory/contracts/rows/connectors";
import type { Clock } from "@nd-factory/core/clock";

// 相手から読んで保存した道具の一覧（docs/nd-factory/connectors.md の「コネクタの中継」）

const READ_EVERY_MS = 24 * 60 * 60_000;

/** 宣言が説明と引数の形まで持つ道具（REST API の種類とログインの型）。相手から一覧を読む種類では空 */
const declaredTools = (connector: Connector): ConnectorStoredTool[] =>
  connector.type === "login"
    ? connector.tools.map(({ name, description, input_schema }) => ({ name, description, input_schema }))
    : connector.tools.flatMap(({ name, rest }) => (rest === undefined ? [] : [{ name, description: rest.description, input_schema: rest.input_schema }]));

/** 接続の道具の一覧。相手から一度も読めていなければ null */
export function toolsOf(connector: Connector, { tools }: ConnectorConnectionRow): readonly ConnectorStoredTool[] | null {
  const declared = declaredTools(connector);
  return declared.length > 0 ? declared : (tools ?? null);
}

/** 一覧を読み直す時か。まだ読めていないか、読んでから 1 日たった。REST API の種類とログインの型は、宣言が一覧なので読まない */
export const toolsAreDue = (connector: Connector, { tools_read_at }: ConnectorConnectionRow, clock: Clock): boolean =>
  declaredTools(connector).length === 0 && (tools_read_at === undefined || clock.epochMs() - Date.parse(tools_read_at) >= READ_EVERY_MS);

const canonical = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(canonical) : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, one]) => [key, canonical(one)])) : value;
const wordingOf = ({ description, input_schema }: Pick<ConnectorStoredTool, "description" | "input_schema">): string => JSON.stringify(canonical([description, input_schema]));

/** 本人に見せた名前・説明・引数の形の印。認めるときに、見せたものから変わっていないかを照らす */
export const digestOf = (tool: ConnectorStoredTool): string => createHash("sha256").update(JSON.stringify([tool.name, wordingOf(tool)])).digest("hex");

/** 保存した道具の説明か引数の形が、いま読んだものと違うか */
export const isChanged = (stored: ConnectorStoredTool, latest: ConnectorStoredTool): boolean => stored.changed !== undefined || wordingOf(stored) !== wordingOf(latest);

/**
 * 前の一覧に、いま読んだ一覧を重ねる。説明か引数の形が前と違う道具は、前のまま残して changed に新しい方を置く（中継が止める）。元に戻れば外す。
 * 相手が一度消した道具も残す。消して足し直すことで、変えた説明を新しい道具として通させない
 */
export function mergeTools(before: readonly ConnectorStoredTool[], now: readonly ConnectorStoredTool[]): ConnectorStoredTool[] {
  const read = new Map(now.map((tool) => [tool.name, tool]));
  const kept = before.map((tool): ConnectorStoredTool => {
    const latest = read.get(tool.name);
    if (latest === undefined) return tool;
    const { changed: _changed, ...accepted } = tool;
    return wordingOf(accepted) === wordingOf(latest) ? accepted : { ...accepted, changed: { description: latest.description, input_schema: latest.input_schema } };
  });
  const known = new Set(before.map(({ name }) => name));
  return [...kept, ...[...read.values()].filter(({ name }) => !known.has(name))];
}
