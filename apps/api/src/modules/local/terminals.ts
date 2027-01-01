import { sessionTerminalCodec, sessionTerminalKey, type SessionTerminalRow, TERMINALS_PER_SESSION } from "@nd-factory/contracts/rows/local/session-terminals";
import { cond, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, parseId } from "@nd-factory/core/ids";
import { supportsFeature } from "../machines/features.ts";
import { load } from "../projects/rows.ts";
import { whenFlagOn } from "../saas/index.ts";
import { failedAtLimit } from "../teams/rules.ts";
import { readContainer } from "./containers.ts";
import { createLink, linkRowExpiry, openableSession, readLiveEditor, sessionCheck } from "./editors.ts";
import type { LocalDeps } from "./index.ts";
import { ownMachine } from "./inputs.ts";
import { isExpired } from "./rows.ts";
import { closeWrite, readTerminals } from "./terminal-rows.ts";
import { wakeMachines } from "./wake.ts";

// ターミナルパネルを開く・閉じる操作（docs/nd-factory/terminal-panel.md の「API の操作」）。開くたび（つなぎ直しも）に、マシンの持ち主本人のログインかを確かめ、
// nd ランタイムへ開いてよいターミナルの ID を渡す。打った文字と出力は中継の暗号化した通だけで運び、ここには届かない

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
// 持ち主でない人には、マシンとセッションがあるかも同じ理由で隠す
const NOT_OWNER = refuse(403, "terminal_not_owner");
const CLOSED = refuse(409, "terminal_closed");

// 中継でつないでよいかの確かめ（openableSession）が断る理由のうち、ターミナルの理由へ読み替えるもの。not_found は、席を外れたか、セッションのチームが違う
const REFUSALS: Readonly<Record<string, HandlerOutput>> = {
  not_found: NOT_OWNER,
  state_mismatch: refuse(409, "session_not_running"),
  session_paused: refuse(409, "session_not_running"),
  containers_unavailable: refuse(409, "machine_offline"),
};
const refusalOf = (output: HandlerOutput): HandlerOutput => (output.result.ok ? undefined : REFUSALS[String(output.result["reason"])]) ?? output;

type Target = { readonly machine_id: string; readonly session_id: string };

const ownTerminalMachine = async (ctx: HandlerContext, machineId: string) => (ctx.principal.kind === "human" ? await ownMachine(ctx, machineId) : null);

/** 開いているターミナルの行。無い・閉じた・期限を過ぎた・ほかのセッションのものは null */
async function openTerminal(ctx: HandlerContext, item: Target & { readonly terminal_id: string }): Promise<SessionTerminalRow | null> {
  const row = (await load<SessionTerminalRow>(ctx.db, sessionTerminalCodec, sessionTerminalKey(item), "local"))?.row;
  return row === undefined || row.session_id !== item.session_id || row.state !== "open" || isExpired(row.expire_at, ctx.clock.epochMs()) ? null : row;
}

/** 新しいターミナルを開くか、切れた後に続きから使う。中継がまだなければ、ブラウザー用のチケットも 1 回だけ返す */
function openHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const item = raw as Target & { readonly terminal_id?: string; readonly editor_id?: string };
    const { principal } = ctx;
    const own = await ownTerminalMachine(ctx, item.machine_id);
    if (own === null || principal.kind !== "human") return NOT_OWNER;
    const sessionId = parseId("ses", item.session_id);
    if (sessionId === null || (await readContainer(ctx.db, own.machine_id, sessionId)) === null) return refuse(409, "session_not_running");
    const session = await openableSession(deps, ctx, item, "editors_unavailable");
    if (!session.ok) return refusalOf(session.refused);
    const { machine, container } = session;
    if (!supportsFeature(machine, "terminal")) return refuse(409, "runtime_outdated");

    const nowMs = ctx.clock.epochMs();
    const opener = { cognito_sub: principal.cognitoSub, login_session_id: principal.sessionId, delivered: false, expire_at: linkRowExpiry(nowMs) };
    let terminalId: string;
    let write: TransactItem;
    if (item.terminal_id === undefined) {
      const opened = (await readTerminals(ctx.db, machine.machine_id)).filter((row) => row.session_id === container.session_id && row.state === "open" && !isExpired(row.expire_at, nowMs));
      if (opened.length >= TERMINALS_PER_SESSION) return { result: failedAtLimit(409, "terminal_limit", opened.length, TERMINALS_PER_SESSION), writes: [] };
      terminalId = newId("trm", ctx.clock);
      const row: Omit<SessionTerminalRow, "incarnation" | "schema_version"> = { version: 1, machine_id: machine.machine_id, terminal_id: terminalId, session_id: container.session_id, team_id: container.team_id, ...opener, state: "open", created_at: ctx.clock.iso() };
      write = putIfAbsent({ table: "local", item: rowToCreate(sessionTerminalCodec, row), onConflict: "fail" });
    } else {
      const row = await openTerminal(ctx, { ...item, terminal_id: item.terminal_id });
      if (row === null) return CLOSED;
      terminalId = row.terminal_id;
      // 続きから使う人のサインインで切れるよう、開いた人を書き直す。nd ランタイムが ID を受け損ねていても使えるよう、もう一度渡す
      const update = [...Object.entries(opener).map(([path, value]) => ({ kind: "set" as const, path, value })), { kind: "increment" as const, path: "version", by: 1 }];
      write = { table: "local", op: "update", key: sessionTerminalKey(row), update, condition: cond.and(cond.exists("pk"), cond.eq("state", "open")), onConflict: "state_mismatch" };
    }
    // つないでいる中継の行にも、サインインが残っている。別のサインインの中継は使い回さない
    const live = item.editor_id === undefined ? null : await readLiveEditor(ctx.db, { ...item, editor_id: item.editor_id }, nowMs);
    const link = live?.login_session_id === principal.sessionId ? null : await createLink(session, ctx);
    return {
      result: { ok: true, item: { terminal_id: terminalId, session_id: container.session_id, link: link?.item ?? null } },
      writes: [write, ...(link?.writes ?? []), sessionCheck(container)],
      afterCommit: async () => void (await wakeMachines(deps, ctx.db, principal.userId, { type: "session", machineId: machine.machine_id })),
    };
  };
}

/** ターミナルを閉じ、nd ランタイムにシェルを終えさせる。止まったマシンのものも閉じられる */
function closeHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const item = raw as Target & { readonly terminal_id: string };
    const machine = await ownTerminalMachine(ctx, item.machine_id);
    if (machine === null) return NOT_OWNER;
    const row = await openTerminal(ctx, item);
    if (row === null) return CLOSED;
    return {
      result: { ok: true, item: { terminal_id: row.terminal_id } },
      writes: [closeWrite(row, "state_mismatch")],
      afterCommit: async () => void (await wakeMachines(deps, ctx.db, machine.user_id as Id<"usr">, { type: "session", machineId: machine.machine_id })),
    };
  };
}

export const sessionTerminalsHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_terminals.open": whenFlagOn(deps.flags ?? { isOn: async () => false }, "terminal_panel", openHandler(deps)),
  // 開いた後にトグルを Off にしても、閉じられるようにする
  "session_terminals.close": closeHandler(deps),
});
