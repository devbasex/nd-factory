import { SESSION_TERMINALS_MAX, type SessionTerminalInstruction } from "@nd-factory/contracts/machine-endpoint";
import { SESSION_TERMINAL_PREFIX, sessionTerminalCodec, sessionTerminalKey, type SessionTerminalRow } from "@nd-factory/contracts/rows/local/session-terminals";
import { cond, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { loadAll } from "../projects/rows.ts";

// ターミナルパネルのターミナルの行（docs/nd-factory/terminal-panel.md の「API の操作」）。nd ランタイムへの指示と、切るときに引くことだけに使う。
// シェルと中身は nd ランタイムが持ち、ここには届かない

/** マシンのターミナルの行 */
export const readTerminals = async (db: Db, machineId: string): Promise<SessionTerminalRow[]> =>
  (await loadAll<SessionTerminalRow>(db, sessionTerminalCodec, `MACHINE#${machineId}`, SESSION_TERMINAL_PREFIX, "local")).map(({ row }) => row);

/** nd ランタイムに終えさせる指示へ書き換える。並んだ受け渡しに負けないよう、版は照らさない */
export const closeWrite = (row: SessionTerminalRow, onConflict: TransactItem["onConflict"]): TransactItem => ({
  table: "local",
  op: "update",
  key: sessionTerminalKey(row),
  update: [{ kind: "set", path: "state", value: "closed" }, { kind: "set", path: "delivered", value: false }, { kind: "increment", path: "version", by: 1 }],
  condition: cond.and(cond.exists("pk"), cond.eq("state", "open")),
  onConflict,
});

/** マシンの、条件に合うターミナルを閉じる。投げずにログへ残す（終えさせられなくても、中継が切れてから 15 分で nd ランタイムがシェルを終える） */
export async function closeTerminals(db: Db, machineId: string, match: (row: SessionTerminalRow) => boolean, log?: Logger): Promise<void> {
  try {
    for (const row of (await readTerminals(db, machineId)).filter((row) => row.state === "open" && match(row))) await writeAtomically(db, [closeWrite(row, "fail")]);
  } catch (error) {
    log?.warn("ターミナルを閉じられない", { error: error instanceof Error ? error.name : "unknown" });
  }
}

/** セッションの開いているターミナルの行を、中継の期限と一緒に延ばす。先に消えると、切るときに引けない */
export async function keepTerminals(db: Db, machineId: string, sessionId: string, expireAt: number): Promise<void> {
  for (const row of (await readTerminals(db, machineId)).filter((row) => row.session_id === sessionId && row.state === "open")) {
    await writeAtomically(db, [{ table: "local", op: "update", key: sessionTerminalKey(row), update: [{ kind: "set", path: "expire_at", value: expireAt }], condition: cond.exists("pk"), onConflict: "fail" }]);
  }
}

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

/** まだ渡していない open と、終わったと届いていないすべての close を渡す。close は、応答が届かなくても次の受け取りでもう一度渡る */
export async function terminalInstructions(db: Db, machineId: string): Promise<SessionTerminalInstruction[]> {
  const rows = (await readTerminals(db, machineId)).filter(({ state, delivered }) => state === "closed" || !delivered);
  // 終えさせる指示を先に渡す
  const ordered = rows.toSorted((a, b) => a.state.localeCompare(b.state)).slice(0, SESSION_TERMINALS_MAX);
  const out: SessionTerminalInstruction[] = [];
  for (const row of ordered) {
    const claimed =
      row.delivered ||
      (await writeAtomically(db, [{ table: "local", op: "update", key: sessionTerminalKey(row), update: [{ kind: "set", path: "delivered", value: true }, { kind: "increment", path: "version", by: 1 }], condition: cond.eq("version", row.version), onConflict: "fail" }])).ok;
    if (claimed) out.push({ session_id: row.session_id as Id<"ses">, terminal_id: row.terminal_id as Id<"trm">, action: row.state === "open" ? "open" : "close" });
  }
  return out;
}

/** nd ランタイムがもう持たないターミナルの行を消す。ids は、nd ランタイムが受けていてまだ終わっていない ID の全部。返す値は、渡す指示が残っているか */
export async function settleTerminals(db: Db, machineId: string, ids: readonly string[]): Promise<boolean> {
  const held = new Set(ids);
  let pending = false;
  for (const row of await readTerminals(db, machineId)) {
    const isGone = !held.has(row.terminal_id) && (row.delivered || row.state === "closed");
    if (isGone) await writeAtomically(db, [{ table: "local", op: "delete", key: sessionTerminalKey(row), condition: cond.eq("version", row.version), onConflict: "fail" }]);
    else pending ||= row.state === "closed" || !row.delivered;
  }
  return pending;
}
