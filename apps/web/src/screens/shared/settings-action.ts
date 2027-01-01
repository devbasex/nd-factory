import type { Capacity } from "@nd-factory/contracts/capacity";
import { useCallback, useContext, useRef, useState } from "react";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import type { RouteId } from "../../routes/route-table.ts";
import { SessionFeedContext } from "../local/session-feed.ts";
import { type RefusalNext, refusalNextOf, refusalTargetOf } from "./refusal-next.ts";
import { capacityOf } from "./reply-verdict.ts";
import { useWriter } from "./use-writer.ts";
import type { PressAsk, SubmitContext, UnconfirmedWrite, WriteOutcome } from "./write.ts";

// 設定のページ（R8〜R10）の書き込みの確定と結果の文言。確定の後と拒まれた後は、書いた後の読み直しの表（stale-reads.ts）が開いている読み出しを読み直す。
// reload は、表で決まらないフロントの値（読み出しの外で持つ値）を読み直すときだけ渡す。
// 確定待ちに置いた件はフロントの確定待ちのバッジ（usePendingEntry）が出す

// capacity は、待っても通らない上限で断られ、API が今の値・上限・減らし方を返したときだけ持つ
type ActionNote = { key: MessageKey; alert: boolean; params?: Readonly<Record<string, string | number>>; refused?: Refused; capacity?: Capacity };
// 確定したときの文言。差し込む値（名前など）があれば params に渡す
export type DoneNote = MessageKey | { key: MessageKey; params: Readonly<Record<string, string | number>> };
const doneNote = (done: DoneNote): ActionNote => (typeof done === "string" ? { key: done, alert: false } : { ...done, alert: false });

// 拒まれた理由を受け、代わりの操作で続けるなら真を返す。真なら、拒まれた文言を出さない
type OnRejected = (reason: string) => boolean;

// 照合できない間に、フロントが確かめても送ってよいと決められなかった押下。聞いた中身と、聞いた後に新しいキーで送る値
type Pressed = { op: string; values: unknown; ctx: SubmitContext; done: DoneNote; onConfirmed?: (item: Record<string, unknown>) => void; onRejected?: OnRejected };
type Asked = { ask: PressAsk; pressed: Pressed };
// できるようになれば通る理由で断られた押下と、次の一手。送った中身をそのまま持ち、人がもう一度押すまで送らない
type Refused = { next: RefusalNext; pressed: Pressed };

const pressedOf = (op: string, values: unknown, ctx: SubmitContext, done: DoneNote, onConfirmed: Pressed["onConfirmed"], onRejected?: OnRejected): Pressed => ({
  op,
  values,
  ctx,
  done,
  ...(onConfirmed === undefined ? {} : { onConfirmed }),
  ...(onRejected === undefined ? {} : { onRejected }),
});

export type SettingsAction = {
  run(op: string, values: unknown, ctx: Omit<SubmitContext, "onChecking">, done: DoneNote, onConfirmed?: (item: Record<string, unknown>) => void, onRejected?: OnRejected): void;
  busy: boolean;
  note: ActionNote | null;
  // 拒まれた理由のコード。拒まれていなければ null
  rejected: string | null;
  left: UnconfirmedWrite | null;
  recheck(): void;
  // 残った件を確かめ直し、確定したら run と同じ文言と後の処理を当てる
  recheckAs(done: DoneNote, onConfirmed?: (item: Record<string, unknown>) => void): void;
  // 残った件があっても、確認のダイアログの後に、渡した値を新しいキーで送る
  runAnew: SettingsAction["run"];
  // 聞いている押下。聞いていなければ null
  asked: Asked | null;
  // 聞いた押下を新しいキーで送る
  sendAsked(): void;
  dropAsked(): void;
  // 断られた押下を、断られたときの内容のまま、もう一度送る。文言（note）に refused が無ければ何もしない
  again(): void;
  setNote(note: ActionNote | null): void;
};

export type SettingsActionOptions = {
  returnTo: string;
  routeProjectId?: string | null;
  failed: MessageKey;
  // 押した操作の値に無い、対象のリポジトリの名前。次の一手が開く所に使う
  repository?: string | undefined;
  // 表で決まらない、フロントの値の読み直し。無ければ表に任せる
  reload?: () => void;
  // 枠の操作で読み直す書き込み（招待の受け入れ）の、枠のクライアント
  frame?: RouteClient<"frame">;
  // 拒まれた理由の文言。無ければ理由のコードの文言
  rejectedKey?: (status: number, reason: string) => MessageKey;
  // 送り直しを止めた後の読み直しで対象が変わったと分かったら、確定と同じに扱う。招待の受け入れは、加わったかだけを確かめるため
  changedIsDone?: boolean;
};

export function useSettingsAction<R extends RouteId>(client: RouteClient<R>, io: ScreenIo, options: SettingsActionOptions): SettingsAction {
  const { returnTo, routeProjectId = null, failed, repository, reload = () => {}, frame, rejectedKey = (_status, reason) => reasonKey(reason), changedIsDone = false } = options;
  const writer = useWriter(client, io, { returnTo, routeProjectId, ...(frame === undefined ? {} : { frame }) });
  // 送っている数。確定の後の処理が次を続けて送っても、前の送信の終わりで空いたことにしない
  const [sending, setSending] = useState(0);
  const busy = sending > 0;
  const [note, setNote] = useState<ActionNote | null>(null);
  const [rejected, setRejected] = useState<string | null>(null);
  const [left, setLeft] = useState<UnconfirmedWrite | null>(null);
  const [asked, setAsked] = useState<Asked | null>(null);
  const onChecking = useCallback(() => setNote({ key: "screens.decision.states.checking", alert: false }), []);

  // セッションを指す操作は、プロジェクトとリポジトリを送らないので、一覧の行から読む
  const { containers } = useContext(SessionFeedContext);
  const refusedOf = (reason: string, pressed: Pressed | null): { refused?: Refused } => {
    const row = containers.find((c) => c.session_id === pressed?.ctx.ids?.["session_id"]);
    const next = pressed === null ? null : refusalNextOf(reason, refusalTargetOf(pressed.ctx.ids, pressed.values, row, { project_id: routeProjectId, repository }));
    return pressed === null || next === null ? {} : { refused: { next, pressed } };
  };

  const settle = (outcome: WriteOutcome, done: DoneNote, onConfirmed: Pressed["onConfirmed"], pressed: Pressed | null) => {
    setLeft(null);
    setRejected(null);
    if (outcome.kind === "unconfirmed" && outcome.row === "changed" && changedIsDone) {
      setNote(doneNote(done));
      onConfirmed?.({});
      return;
    }
    switch (outcome.kind) {
      case "confirmed":
        setNote(doneNote(done));
        reload();
        onConfirmed?.((outcome.item["item"] ?? {}) as Record<string, unknown>);
        return;
      case "rejected":
        if (pressed?.onRejected?.(outcome.reason) === true) return;
        setRejected(outcome.reason);
        setNote({ key: rejectedKey(outcome.status, outcome.reason), alert: true, ...refusedOf(outcome.reason, pressed), ...capacityOf(outcome) });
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
      case "ask":
        setNote(null);
        setAsked(pressed === null ? null : { ask: outcome.ask, pressed });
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

  const send = async (go: () => Promise<WriteOutcome>, done: DoneNote, onConfirmed: Pressed["onConfirmed"], pressed: Pressed | null) => {
    setSending((count) => count + 1);
    setNote(null);
    try {
      settle(await go(), done, onConfirmed, pressed);
    } catch {
      setNote({ key: failed, alert: true });
    } finally {
      setSending((count) => count - 1);
    }
  };

  const press = (pressed: Pressed) => void send(() => writer.submit(pressed.op as never, pressed.values, pressed.ctx), pressed.done, pressed.onConfirmed, pressed);
  // 確認のダイアログの後に新しいキーで送る。代わりの操作（onRejected）には進めない
  const pressAnew = ({ op, values, ctx, done, onConfirmed }: Pressed) =>
    void send(() => writer.startAnew({ op, values, ctx }), done, onConfirmed, pressedOf(op, values, ctx, done, onConfirmed));

  return {
    run: (op, values, base, done, onConfirmed, onRejected) => press(pressedOf(op, values, { ...base, onChecking }, done, onConfirmed, onRejected)),
    busy,
    note,
    rejected,
    left,
    recheck: () => {
      if (left !== null) void send(() => writer.recheck(left), "result.confirmed", undefined, null);
    },
    recheckAs: (done, onConfirmed) => {
      if (left !== null) void send(() => writer.recheck(left), done, onConfirmed, null);
    },
    runAnew: (op, values, base, done, onConfirmed) => pressAnew(pressedOf(op, values, { ...base, onChecking }, done, onConfirmed)),
    asked,
    sendAsked: () => {
      if (asked === null) return;
      setAsked(null);
      pressAnew(asked.pressed);
    },
    dropAsked: () => setAsked(null),
    again: () => {
      const refused = note?.refused;
      if (refused === undefined) return;
      // つながっていなければ、断られた内容を持ったまま、つながってから押すよう出す
      if (!io.online()) return setNote({ key: "common.needsConnection", alert: false, refused });
      press(refused.pressed);
    },
    setNote,
  };
}

/** 送る操作と、結果の分からない件の確かめ直し。最後に押した操作の文言と後の処理を覚え、確かめ直して確定したら同じに当てる */
export function usePressed(action: SettingsAction): Pick<SettingsAction, "run" | "recheck"> {
  const pressed = useRef<{ done: DoneNote; onConfirmed: (item: Record<string, unknown>) => void } | null>(null);
  return {
    run: (op, values, ctx, done, onConfirmed = () => undefined) => {
      pressed.current = { done, onConfirmed };
      action.run(op, values, ctx, done, onConfirmed);
    },
    recheck: () => (pressed.current === null ? action.recheck() : action.recheckAs(pressed.current.done, pressed.current.onConfirmed)),
  };
}
