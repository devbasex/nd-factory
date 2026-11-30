import { useCallback, useState } from "react";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import type { RouteId } from "../../routes/route-table.ts";
import { useWriter } from "./use-writer.ts";
import type { SubmitContext, UnconfirmedWrite, WriteOutcome } from "./write.ts";

// 設定の画面（R8・R10）の書き込みの確定と結果の文言。確定の後と拒まれた後は読み直し、
// 確定待ちに置いた件は画面の確定待ちのバッジ（usePendingEntry）が出す

export type ActionNote = { key: MessageKey; alert: boolean };

// 照合できない間の印で止めた押下。確認のダイアログを通してから新しいキーで送る
type Blind = { op: string; values: unknown; ctx: SubmitContext; done: MessageKey; onConfirmed?: (item: Record<string, unknown>) => void };

export type SettingsAction = {
  run(op: string, values: unknown, ctx: Omit<SubmitContext, "onChecking">, done: MessageKey, onConfirmed?: (item: Record<string, unknown>) => void): void;
  busy: boolean;
  note: ActionNote | null;
  // 拒まれた理由のコード。拒まれていなければ null
  rejected: string | null;
  left: UnconfirmedWrite | null;
  recheck(): void;
  blind: boolean;
  sendBlind(): void;
  dropBlind(): void;
  setNote(note: ActionNote | null): void;
};

export function useSettingsAction<R extends RouteId>(
  client: RouteClient<R>,
  io: ScreenIo,
  options: { returnTo: string; routeProjectId?: string | null; failed: MessageKey; reload: () => void },
): SettingsAction {
  const { returnTo, routeProjectId = null, failed, reload } = options;
  const writer = useWriter(client, io, { returnTo, routeProjectId });
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<ActionNote | null>(null);
  const [rejected, setRejected] = useState<string | null>(null);
  const [left, setLeft] = useState<UnconfirmedWrite | null>(null);
  const [blind, setBlind] = useState<Blind | null>(null);
  const onChecking = useCallback(() => setNote({ key: "screens.decision.states.checking", alert: false }), []);

  const settle = (outcome: WriteOutcome, done: MessageKey, onConfirmed: Blind["onConfirmed"], pressed: Blind | null) => {
    setLeft(null);
    setRejected(null);
    switch (outcome.kind) {
      case "confirmed":
        setNote({ key: done, alert: false });
        reload();
        onConfirmed?.((outcome.item["item"] ?? {}) as Record<string, unknown>);
        return;
      case "rejected":
        setRejected(outcome.reason);
        setNote({ key: reasonKey(outcome.reason), alert: true });
        reload();
        return;
      case "unconfirmed":
        if (outcome.row === "not_confirmed") setNote({ key: "screens.decision.states.notConfirmed", alert: false });
        else if (outcome.row === "changed") setNote({ key: "screens.decision.states.resultUnknown", alert: false });
        else {
          setNote({ key: outcome.row === "in_progress" ? "screens.decision.states.inProgress" : "screens.decision.states.unconfirmed", alert: false });
          setLeft(outcome.pending);
        }
        reload();
        return;
      case "resume":
        setNote({ key: "write.resume.note", alert: false });
        setLeft(outcome.pending);
        return;
      case "confirm-first":
        setNote(null);
        setBlind(pressed);
        return;
      case "busy":
        setNote({ key: "write.busy", alert: false });
        return;
      case "offline":
        setNote({ key: "common.needsConnection", alert: false });
        return;
      case "pending":
      case "queued":
      case "aborted":
        setNote(null);
        return;
      default:
        setNote({ key: failed, alert: true });
    }
  };

  const send = async (go: () => Promise<WriteOutcome>, done: MessageKey, onConfirmed: Blind["onConfirmed"], pressed: Blind | null) => {
    setBusy(true);
    setNote(null);
    try {
      settle(await go(), done, onConfirmed, pressed);
    } catch {
      setNote({ key: failed, alert: true });
    } finally {
      setBusy(false);
    }
  };

  return {
    run: (op, values, base, done, onConfirmed) => {
      const ctx: SubmitContext = { ...base, onChecking };
      const pressed: Blind = { op, values, ctx, done, ...(onConfirmed === undefined ? {} : { onConfirmed }) };
      void send(() => writer.submit(op as never, values, ctx), done, onConfirmed, pressed);
    },
    busy,
    note,
    rejected,
    left,
    recheck: () => {
      if (left !== null) void send(() => writer.recheck(left), "result.confirmed", undefined, null);
    },
    blind: blind !== null,
    sendBlind: () => {
      if (blind === null) return;
      const pressed = blind;
      setBlind(null);
      void send(() => writer.startAnew({ op: pressed.op, values: pressed.values, ctx: pressed.ctx }), pressed.done, pressed.onConfirmed, null);
    },
    dropBlind: () => setBlind(null),
    setNote,
  };
}
