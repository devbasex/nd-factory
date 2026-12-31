import type { Capacity } from "@nd-factory/contracts/capacity";
import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import type { RouteId } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { FailureSteps } from "../../ui/failure-steps.tsx";
import { useCancel } from "../settings/settings-pane.tsx";
import { CapacityNote } from "./capacity-note.tsx";
import { type ScreenReadView, valueOf } from "./read.ts";
import { type RefusalNext, refusalNextOf, refusalTargetOf } from "./refusal-next.ts";
import { RefusalNextStep } from "./refusal-next-step.tsx";
import type { DoneNote } from "./settings-action.ts";
import { useWriter } from "./use-writer.ts";
import type { WriteOutcome } from "./write.ts";

// すぐ保存と「元に戻す」（docs/nd-factory/detail/web-settings.md の「すぐ保存と元に戻す」）。押した 1 か所だけを送り、結果をそのまとまりの下に出す。
// 押した分は 1 件ずつ順に送り、版は前の結果から引き継ぐ。S は、変えるもの 1 件の今の状態

/** 送る操作の 1 回分。check の版は、呼び手が base から取る */
type SaveCall = { op: string; values: unknown; ids: Record<string, string>; check?: Record<string, string | number | null> };

/** 変えるもの 1 つ */
export type Change<S> = {
  /** どれの（行の ID）、どのまとまりを変えるか。結果はそのまとまりの下に出る */
  target: string;
  part: string;
  /** 変えた後の状態 */
  next: (now: S) => S;
  /** 送る操作。after は変えた後の状態、base は変える前の確定した状態。「元に戻す」は after に前の状態を渡して呼ぶ */
  call: (after: S, base: S) => SaveCall;
  /** 結果が分からないときに読み直した状態に、この変更が入っているか */
  landed: (read: S, after: S, base: S) => boolean;
  done: DoneNote;
  /** 「元に戻す」と、その結果の文言。前の内容を持たない変更（秘密の値など）では省く。back は、戻すのが別の操作のとき */
  undo?: { done: DoneNote; back?: (before: S, base: S) => SaveCall };
  /** 文字の欄の保存。入力は欄に残るので、「もう一度」を出さずに欄のボタンから送り直す。「元に戻す」の失敗には出す */
  field?: boolean;
  /** 重なったときの文言。省けば共通の文 */
  conflict?: MessageKey;
  onSaved?: () => void;
  /** 押した所。「元に戻す」と「もう一度」の後に、フォーカスを返す */
  origin?: HTMLElement;
};

type SaveNote = {
  target: string;
  part: string;
  alert: boolean;
  text: Exclude<DoneNote, string>;
  reason: MessageKey | null;
  /** サーバーが返した理由のコード。ビギナーモードの「詳しい記録」に出す */
  code: string | null;
  /** 待っても通らない上限で断られ、API が返したときの、今の値・上限・減らし方 */
  capacity: Capacity | null;
  undo: (() => void) | null;
  retry: (() => void) | null;
  /** できるようになれば通る理由で断られたときの次の一手と、同じ内容で送り直す操作 */
  refused: { next: RefusalNext; again: () => void } | null;
  origin: HTMLElement | undefined;
};

type Job<S> = { change: Change<S>; undoing: boolean; base: S | undefined };

export type InstantSave<S> = {
  press(change: Change<S>): void;
  /** 送っている変更を重ねた、出す状態。読めていなければ undefined */
  shown(target: string): S | undefined;
  saving(target: string, part: string): boolean;
  note: SaveNote | null;
  /** 項目を閉じたとき。送っている変更は止めず、結果と「元に戻す」だけを消す */
  clear(): void;
};

export type InstantSaveOptions<S> = {
  returnTo: string;
  routeProjectId?: string | null;
  /** 変えるものを読む読み出し */
  read: ScreenReadView<unknown>;
  stateOf: (target: string) => S | undefined;
  /** 版。版を持たない操作で変えるものは null で、確定するたびに読み直し、「元に戻す」の前に今の状態を照らす */
  versionOf: (state: S) => number | null;
  /** 確定した応答のアイテムから、変えた後の状態を作る */
  confirmed: (item: Record<string, unknown>, after: S) => S;
  rejectedKey?: (status: number, reason: string) => MessageKey;
};

// 読み直せて、値が今のものか
const isFresh = (read: ScreenReadView<unknown>) => read.kind === "empty" || (read.kind === "rows" && !read.stale && read.failedAt === null);

const textOf = (done: DoneNote): SaveNote["text"] => (typeof done === "string" ? { key: done, params: {} } : done);

type Latest<S> = { readonly current: InstantSaveOptions<S> };

// 読み直しを頼み、終わったら、読めたかを返す
function useReread<S>(latest: Latest<S>, read: ScreenReadView<unknown>): () => Promise<boolean> {
  // before は頼む前の値で、同じもののままなら読めていない
  const waiter = useRef<{ done: (fresh: boolean) => void; before: unknown } | null>(null);
  const [asked, setAsked] = useState(false);
  const reread = () =>
    new Promise<boolean>((resolve) => {
      waiter.current = { done: resolve, before: valueOf(latest.current.read) };
      latest.current.read.reload();
      setAsked(true);
    });
  useEffect(() => {
    if (!asked || read.reloading) return;
    setAsked(false);
    const asking = waiter.current;
    asking?.done(isFresh(read) && valueOf(read) !== asking.before);
  }, [asked, read]);
  return reread;
}

/** 押した変更の結果を決めるのに要るもの。useInstantSave が描くたびに組む */
type Desk<S> = {
  readonly latest: Latest<S>;
  readonly jobs: { current: Job<S>[] };
  /** 確定した応答の状態。読み直しが追いつくまで、読めた状態より先に見る */
  readonly settled: { readonly current: Map<string, S> };
  readonly reread: () => Promise<boolean>;
  readonly setNote: (note: SaveNote | null) => void;
  readonly redraw: () => void;
  readonly drop: (target: string) => void;
  readonly press: (change: Change<S>, undoing?: boolean, base?: S) => void;
  readonly submit: (call: SaveCall) => Promise<WriteOutcome>;
};

// 送った変更の結果ごとの後始末。結果を出し、待っている変更へ状態を渡すか、捨てる
function settling<S>({ latest, jobs, settled, reread, setNote, redraw, drop, press }: Desk<S>) {
  const say = ({ change }: Job<S>, more: Partial<SaveNote> & Pick<SaveNote, "text">) => {
    const { target, part, origin } = change;
    setNote({ target, part, origin, alert: true, reason: null, code: null, capacity: null, undo: null, retry: null, refused: null, ...more });
  };
  const succeed = async (job: Job<S>, state: S, before: S) => {
    const { change } = job;
    jobs.current = jobs.current.filter((other) => other !== job);
    if (latest.current.versionOf(state) === null) await reread();
    else settled.current.set(change.target, state);
    const following = jobs.current.find((other) => other.change.target === change.target);
    if (following !== undefined) following.base ??= state;
    const { undo } = change;
    // 次の変更を待たせていれば、その結果だけを出す
    if (following === undefined) {
      const back: Change<S> | null = undo === undefined || job.undoing ? null : { ...change, next: () => before, call: undo.back ?? change.call, done: undo.done };
      say(job, { alert: false, text: textOf(change.done), undo: back === null ? null : () => press(back, true, state) });
    }
    change.onSaved?.();
  };
  const conflict = (job: Job<S>) => say(job, { text: { key: job.change.conflict ?? "instantSave.conflict", params: {} } });
  // 確定しなかった。残りは送らずに捨て、前の状態を出す
  const fail = (job: Job<S>, reason: MessageKey | null, { code = null, capacity = null, next = null }: Partial<Pick<SaveNote, "code" | "capacity">> & { next?: RefusalNext | null } = {}) => {
    drop(job.change.target);
    const again = () => press(job.change, job.undoing, job.undoing ? job.base : undefined);
    const retry = next !== null || (job.change.field === true && !job.undoing) ? null : again;
    say(job, { text: { key: "instantSave.failed", params: {} }, reason, code, capacity, retry, refused: next === null ? null : { next, again } });
  };
  // 結果が分からないか、ほかで先に変わった。読み直して、今の状態から決める
  const settleByRead = async (job: Job<S>, after: S, base: S) => {
    const { target } = job.change;
    const readable = await reread();
    const now = latest.current.stateOf(target);
    if (!readable) {
      drop(target);
      const again = () => {
        setNote(null);
        jobs.current = [...jobs.current, job];
        redraw();
        void settleByRead(job, after, base).finally(redraw);
      };
      return say(job, { text: { key: "instantSave.unknown", params: {} }, retry: again });
    }
    if (now !== undefined && job.change.landed(now, after, base)) return succeed(job, now, base);
    drop(target);
    const { versionOf } = latest.current;
    if (now !== undefined && versionOf(now) === versionOf(base)) return fail(job, null);
    conflict(job);
  };
  return { succeed, conflict, fail, settleByRead };
}

// 変更 1 件を送り、結果を決める。途中で投げたら、確定しなかったとして扱う
function sender<S>(desk: Desk<S>): (job: Job<S>, base: S) => Promise<void> {
  const { latest, reread, drop, submit } = desk;
  const { succeed, conflict, fail, settleByRead } = settling(desk);
  const send = async (job: Job<S>, base: S) => {
    const { change } = job;
    const { versionOf, confirmed, rejectedKey = (_status: number, reason: string) => reasonKey(reason) } = latest.current;
    // 版を持たないものは、戻す前に読み直し、自分が保存した状態のままのときだけ戻す
    if (job.undoing && versionOf(base) === null) {
      const readable = await reread();
      const now = latest.current.stateOf(change.target);
      if (!readable) return fail(job, null);
      if (now === undefined || JSON.stringify(now) !== JSON.stringify(base)) {
        drop(change.target);
        return conflict(job);
      }
    }
    const after = change.next(base);
    const call = change.call(after, base);
    const outcome = await submit(call);
    switch (outcome.kind) {
      case "confirmed":
        return succeed(job, confirmed((outcome.item["item"] ?? {}) as Record<string, unknown>, after), base);
      case "rejected":
        if (outcome.reason !== "version_mismatch") {
          const next = refusalNextOf(outcome.reason, refusalTargetOf(call.ids, call.values, { project_id: latest.current.routeProjectId }));
          return fail(job, rejectedKey(outcome.status, outcome.reason), { code: outcome.reason, capacity: outcome.capacity ?? null, next });
        }
        // 自動では送り直さない。見ていた状態を元に決めた変更だからである
        await reread();
        drop(change.target);
        return conflict(job);
      case "unconfirmed":
        return settleByRead(job, after, base);
      case "offline":
        return fail(job, "common.needsConnection");
      case "busy":
        return fail(job, "write.busy");
      case "aborted":
        return drop(change.target);
      default:
        return fail(job, null);
    }
  };
  return (job, base) => send(job, base).catch(() => fail(job, null));
}

export function useInstantSave<S, R extends RouteId>(client: RouteClient<R>, io: ScreenIo, options: InstantSaveOptions<S>): InstantSave<S> {
  const writer = useWriter(client, io, { returnTo: options.returnTo, routeProjectId: options.routeProjectId ?? null });
  // 送っている間に描き直されても、今の読み出しを見る
  const latest = useRef(options);
  latest.current = options;
  const jobs = useRef<Job<S>[]>([]);
  // 確定した応答の状態。読み直しが追いつくまで、読めた状態より先に見る
  const settled = useRef(new Map<string, S>());
  const running = useRef(false);
  const [note, setNote] = useState<SaveNote | null>(null);
  const [, setDrawn] = useState(0);
  const redraw = () => setDrawn((n) => n + 1);
  const reread = useReread(latest, options.read);

  const stateOf = (target: string): S | undefined => {
    const { stateOf: readOf, versionOf } = latest.current;
    const now = readOf(target);
    const own = settled.current.get(target);
    if (now === undefined || own === undefined) return now;
    return (versionOf(own) ?? 0) > (versionOf(now) ?? 0) ? own : now;
  };
  const drop = (target: string) => {
    jobs.current = jobs.current.filter(({ change }) => change.target !== target);
  };

  const press = (change: Change<S>, undoing = false, base?: S) => {
    setNote(null);
    // 同じものを送っている間に押した分は、前の結果が決まってから、その状態に重ねる
    const waiting = jobs.current.some((job) => job.change.target === change.target);
    jobs.current = [...jobs.current, { change, undoing, base: base ?? (waiting ? undefined : stateOf(change.target)) }];
    redraw();
    if (!running.current) void run();
  };

  const submit = async (call: SaveCall): Promise<WriteOutcome> => {
    const { op, values, ids, check } = call;
    const ctx = { ids, ...(check === undefined ? {} : { check }) };
    const outcome = await writer.submit(op as never, values, ctx);
    // 前の版のフロントが残した、結果の分からない件。版か今の状態を照らして送るので、続けて送ってよい
    return outcome.kind === "resume" ? writer.startAnew({ op, values, ctx }) : outcome;
  };

  const send = sender<S>({ latest, jobs, settled, reread, setNote, redraw, drop, press, submit });
  const run = async () => {
    running.current = true;
    for (let job = jobs.current[0]; job !== undefined; job = jobs.current[0]) {
      const base = job.base;
      if (base === undefined) drop(job.change.target);
      else {
        job.base = base;
        await send(job, base);
      }
      redraw();
    }
    running.current = false;
  };

  return {
    press: (change) => press(change),
    shown: (target) => {
      const now = stateOf(target);
      return now === undefined ? undefined : jobs.current.reduce<S>((state, { change }) => (change.target === target ? change.next(state) : state), now);
    },
    saving: (target, part) => jobs.current.some(({ change }) => change.target === target && change.part === part),
    note,
    clear: () => setNote(null),
  };
}

/** 変えたまとまりのすぐ下に出す、保存しているところ・結果・「元に戻す」・「もう一度」。まとまりを包む要素に data-save-part を付ける */
export function SaveResult<S>({ save, target, part, online, name }: { save: InstantSave<S>; target: string; part: string; online: boolean; name?: string }) {
  const { t, guideMode } = useI18n();
  if (save.saving(target, part)) {
    return (
      <p className="nd-note" role="status">
        {t("instantSave.saving")}
      </p>
    );
  }
  const { note } = save;
  if (note === null || note.target !== target || note.part !== part) return null;
  // 押したボタンは消えるので、変えた所へフォーカスを返す
  const andReturn = (go: () => void) => (event: MouseEvent<HTMLButtonElement>) => {
    const box = event.currentTarget.closest("[data-save-part]");
    flushSync(go);
    const back = note.origin?.isConnected === true ? note.origin : box?.querySelector<HTMLElement>("button, input");
    back?.focus();
  };
  const text = `${name === undefined ? "" : `${name}: `}${t(note.text.key, note.text.params)}${note.reason === null ? "" : ` ${t(note.reason)}`}`;
  const retry =
    note.retry === null ? null : (
      <Button needsConnection={!online} onClick={andReturn(note.retry)}>
        {t("common.retry")}
      </Button>
    );
  const refused = note.refused === null ? null : <RefusalNextStep next={note.refused.next} busy={false} onAgain={note.refused.again} />;
  const capacity = note.capacity === null ? null : <CapacityNote capacity={note.capacity} />;
  if (note.alert && guideMode === "beginner") {
    return (
      <div className="nd-save-result" data-save-result={part}>
        <div className="nd-error" role="alert">
          <FailureSteps happened={text} next={t(refused !== null ? "write.refused.first" : retry === null ? "failure.nextCheck" : "failure.nextRetry")} action={retry} code={note.code} />
        </div>
        {capacity}
        {refused}
      </div>
    );
  }
  return (
    <div className="nd-save-result" data-save-result={part}>
      <p className={note.alert ? "nd-error" : "nd-result"} role={note.alert ? "alert" : "status"}>
        {text}
      </p>
      {capacity}
      {note.undo === null ? null : (
        <Button needsConnection={!online} onClick={andReturn(note.undo)}>
          {t("instantSave.undo")}
        </Button>
      )}
      {retry}
      {refused}
    </div>
  );
}

/** 「編集」で開いた文字の欄。「保存」か「キャンセル」（Esc も同じ）で終える。開いている間だけ描く */
export function SaveField({ label, ready, busy, online, onSave, onCancel, children }: { label: MessageKey; ready: boolean; busy: boolean; online: boolean; onSave: () => void; onCancel: () => void; children: ReactNode }) {
  const { t } = useI18n();
  const cancel = useCancel({ busy, onCancel });
  return (
    <div ref={cancel.box} data-save-field="">
      {children}
      <div className="nd-pane-actions">
        <Button variant="primary" needsConnection={!online} disabled={busy || !ready} onClick={onSave}>
          {t(label)}
        </Button>
        <Button disabled={busy} onClick={cancel.request}>
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  );
}
