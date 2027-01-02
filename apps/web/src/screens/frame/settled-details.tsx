import { useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { Link, type Location, useLocation, useNavigate } from "react-router";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { detailPanelId, itemOfDetail } from "../../ui/panels.ts";
import { lineText, type MessageLine, type MessageRecord, type SystemMessage, SystemMessagesContext } from "../../ui/system-messages.ts";
import { SessionFeedContext } from "../local/session-feed.ts";
import { sessionPath } from "../local/session-nav.tsx";
import { answerDrafts, answerWordKey } from "../shared/approval-answer.tsx";
import type { Approval } from "../shared/approval-material.tsx";
import { type DetailMark, type DetailMarks, DetailMarksContext } from "../shared/detail-marks.ts";
import { useVisibleReload } from "../shared/visible-reload.ts";
import { AnsweredContext, entriesOf, type Entry, entryTitle, isAnsweredIn } from "../waiting-list.tsx";
import { approvalIdOf, waitingPath } from "./bell-items.ts";
import { itemOf } from "./dock-places.ts";
import { focusMain } from "./focus-main.ts";
import { type PanelDock, PanelDockContext } from "./panel-dock.ts";

// 承認待ち・問い合わせの一覧から消えた依頼の詳細を閉じ、題と結果をシステムメッセージに出す見張り（docs/nd-factory/panel-layout-waiting.md の「回答した後」）。
// 枠に 1 つ置き、一覧と同じ値を見る。一覧に並んでいた行が消えたときだけ動くので、もう済んだ依頼を通知や履歴から開いた詳細は閉じない

/** システムメッセージの出どころ */
const SCOPE = "settled-request";
const NOTHING_ANSWERED: ReadonlyMap<string, string> = new Map();

/** 一覧に並んでいた行。group は、1 枚にまとまっていた依頼の行の鍵（自分を含む） */
type Listed = { entry: Entry; group: readonly string[] };
/** 一覧から消え、詳細が開いたままの行。asked は、結果を読みに行った回 */
type Gone = Listed & { isOwn: boolean; approval: Approval | null; asked: number | null };

/** 一覧に並ぶ行。まとめた依頼も、詳細は依頼ごとに開けるので 1 つずつ入れる */
function listedOf(entries: readonly Entry[]): ReadonlyMap<string, Listed> {
  return new Map(
    entries.flatMap((entry) => {
      const group = [entry.key, ...entry.twins];
      return group.map((key) => [key, { entry: { ...entry, key, approval: entry.approval === null ? null : { ...entry.approval, id: approvalIdOf(key)! } }, group }] as const);
    }),
  );
}

const isAnsweredHere = ({ answers }: DetailMark): boolean => [...answers.values()].some(({ answeredHere }) => answeredHere);

/** 答えた知らせのうち、「この端末から回答しました」より詳しく出すもの */
const NOTE_RESULTS: Readonly<Partial<Record<MessageKey, MessageKey>>> = {
  "screens.approvals.notes.dismissed": "systemMessages.settledRequest.handledHere",
  "screens.approvals.notes.connectorApproved": "systemMessages.settledRequest.connectorApproved",
  "screens.approvals.notes.connectorDeclined": "systemMessages.settledRequest.connectorDeclined",
  "screens.approvals.notes.authDone": "systemMessages.settledRequest.authDone",
  "screens.approvals.notes.authDeclined": "systemMessages.settledRequest.authDeclined",
};

/** 期限のある種類の期限。ほかは null */
function deadlineOf({ item }: Entry): string | null {
  if (item?.about.type === "browser") return item.about.approval.expires_at;
  return item?.about.type === "connector" ? item.about.confirmation.expires_at : null;
}

/** 依頼の答え。答えに添えた文は端末に残さないので入れない */
function answerLines(approval: Approval): MessageLine[] {
  const { answer } = approval;
  if (answer === null) return [];
  return [
    ...(answer.word === "reply" ? [] : [{ key: answerWordKey(approval, answer.word) }]),
    ...(answer.option === null ? [] : [{ key: "systemMessages.settledRequest.option" as const, values: { option: answer.option } }]),
  ];
}

/** 消えた行の結果。まだ分からなければ null */
function outcomeOf({ entry, isOwn, approval }: Gone, { note }: DetailMark, isFresh: boolean, now: number): readonly MessageLine[] | null {
  if (entry.approval !== null) {
    if (approval === null) return null;
    if (approval.state === "canceled") return [{ key: "systemMessages.settledRequest.canceled" }];
    return [{ key: isOwn ? "systemMessages.settledRequest.answeredHere" : "systemMessages.settledRequest.answeredElsewhere" }, ...answerLines(approval)];
  }
  if (isOwn) return [{ key: (note === null ? undefined : NOTE_RESULTS[note]) ?? "systemMessages.settledRequest.answeredHere" }];
  // 端末の写しと、読めなかった回の値では、消えたと決めない
  if (!isFresh) return null;
  const deadline = deadlineOf(entry);
  return [{ key: deadline !== null && Date.parse(deadline) <= now ? "systemMessages.settledRequest.expired" : "systemMessages.settledRequest.ended" }];
}

/** 送っていない書きかけの文が残っているか。まだ見ていないタブの文は、タブに残した置き場にだけある */
function hasDraft(marks: readonly DetailMark[], approval: Approval | null, owner: string | null): boolean {
  const written = marks.flatMap(({ answers }) => [...answers.values()].flatMap(({ texts, answeredHere }) => (answeredHere ? [] : texts)));
  const kept = approval === null ? null : answerDrafts(owner, approval.approval_id, approval.material_digest).read("reason");
  const sent = approval?.answer?.reason?.trim();
  return [...written, ...(typeof kept === "string" ? [kept] : [])].some((text) => text.trim() !== "" && text.trim() !== sent);
}

/** 履歴に残す中身。依頼は題も残す。会話の中の質問とコマンドは、会話の本文に当たるので、種類の名前だけを残して会話を指す */
function recordOf({ approval, kind, item }: Entry, title: string, lines: readonly MessageLine[]): MessageRecord {
  if (approval !== null) return { lines, targets: [{ approval_id: approval.id, project_id: approval.projectId, title }] };
  const place = item?.place ?? null;
  return {
    // コネクタの題はサービスの名前を差し込むので、結果だけを残す
    ...(kind === "connector" || kind === "auth" ? {} : { title: { key: `screens.approvals.titles.${kind}` as const } }),
    lines,
    targets: place === null ? [] : [{ machine_id: place.machine_id, session_id: place.container_id }],
  };
}

type Closed = { entry: Entry; title: string; lines: readonly MessageLine[]; notes: readonly MessageLine[] };

function messageOf({ entry, title, lines, notes }: Closed, i18n: I18n): SystemMessage {
  const { t } = i18n;
  const place = entry.item?.place ?? null;
  return {
    scope: SCOPE,
    kind: entry.key,
    // 待ちへ戻った依頼にもう一度答えたら、別の出来事として出す
    mark: [entry.mark, ...lines.map(({ key }) => key)].join("\n"),
    style: "notice",
    title,
    text: [...lines, ...notes].map((line) => lineText(line, i18n)).join(" ・ "),
    record: recordOf(entry, title, lines),
    detail:
      entry.approval !== null ? (
        <Link to={waitingPath(entry.key)}>{t("systemMessages.history.openRequest")}</Link>
      ) : place === null ? undefined : (
        <Link to={sessionPath(place)}>{t("systemMessages.extension.open")}</Link>
      ),
  };
}

/** 開いている詳細の行の鍵 */
function openRowsOf(dock: PanelDock | null, here: Location): ReadonlySet<string> {
  if (dock !== null) return new Set(dock.openDetails().map(itemOfDetail));
  const shown = itemOf(here);
  return new Set(shown === null ? [] : [shown]);
}

/** 前の一覧の行のうち、一覧から消え、詳細が開いているもの */
function leftRowsOf(before: ReadonlyMap<string, Listed>, listed: ReadonlyMap<string, Listed>, open: ReadonlySet<string>, marks: DetailMarks, answered: ReadonlyMap<string, string>): (readonly [string, Gone])[] {
  return [...before].flatMap(([key, row]) => {
    if (listed.has(key) || !open.has(key)) return [];
    const isOwn = row.group.some((each) => isAnsweredHere(marks.of(each))) || (row.entry.approval === null && isAnsweredIn(answered, row.entry));
    return [[key, { ...row, isOwn, approval: null, asked: null }] as const];
  });
}

/** 詳細を閉じ、システムメッセージに出す中身を返す。書きかけの文が残っていれば閉じない。close は、代わりにほかの依頼の詳細が見えたら真を返す */
function closeSettled({ entry, approval }: Gone, own: DetailMark, group: readonly DetailMark[], lines: readonly MessageLine[], i18n: I18n, owner: string | null, close: (key: string) => boolean): Closed {
  const title = own.title ?? entryTitle(entry, new Map(), i18n);
  if (hasDraft(group, approval, owner)) return { entry, title, lines, notes: [{ key: "systemMessages.settledRequest.kept" }] };
  return { entry, title, lines, notes: close(entry.key) ? [{ key: "systemMessages.settledRequest.othersShown" }] : [] };
}

/** 描くものは無い */
export function SettledDetails({ client, io }: { client: RouteClient<"R6">; io: ScreenIo }) {
  const i18n = useI18n();
  const feed = useContext(SessionFeedContext);
  const [answered] = useContext(AnsweredContext) ?? [NOTHING_ANSWERED];
  const marks = useContext(DetailMarksContext);
  const store = useContext(SystemMessagesContext);
  // パネルの配置で描かない幅（640 px 未満）では null
  const dock = useContext(PanelDockContext);
  const here = useLocation();
  const navigate = useNavigate();
  const { bell, approvals, isFresh } = feed;
  const listed = useMemo(() => (bell === null || approvals === null ? null : listedOf(entriesOf(approvals, bell, feed, answered).all)), [bell, approvals, feed, answered]);
  const before = useRef<ReadonlyMap<string, Listed>>(new Map());
  const gone = useRef(new Map<string, Gone>());
  const messages = useRef<readonly SystemMessage[]>([]);
  const focusesList = useRef(false);
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  // 結果を読む回。読めなかったか、まだ待っていたら、次の間隔でもう一度読む
  const [round, nextRound] = useReducer((count: number) => count + 1, 0);
  useVisibleReload(() => void (gone.current.size > 0 && nextRound()), io);
  // 開いている詳細が先に読んだ結果を使う
  useEffect(() => marks.subscribe(() => void (gone.current.size > 0 && redraw())), [marks]);

  /** 依頼の結果を読む。1 つの回に 1 度だけ */
  const readResult = async (found: Gone) => {
    const asking = found.entry.approval;
    if (asking === null || found.asked === round) return;
    found.asked = round;
    const reply = await client.call("approvals.get", [{ approval_id: asking.id as never }]).catch(() => null);
    const result = reply?.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
    if (result?.ok !== true) return;
    const approval = result.item as Approval;
    if (approval.state === "waiting") return;
    found.approval = approval;
    redraw();
  };

  /** 詳細を閉じる。代わりに見えるのが、ほかの依頼の詳細なら真 */
  const close = (key: string): boolean => {
    if (dock !== null) return dock.closeDetail(detailPanelId(key)) !== null;
    focusesList.current = true;
    void navigate(waitingPath(), { replace: true });
    return false;
  };

  // 一覧の行が消えるのと同じ描き直しで閉じる
  useLayoutEffect(() => {
    if (listed === null || !io.online() || dock?.bound() === false) return;
    const open = openRowsOf(dock, here);
    for (const [key, row] of leftRowsOf(before.current, listed, open, marks, answered)) gone.current.set(key, row);
    before.current = listed;
    const closed: Closed[] = [];
    for (const [key, found] of gone.current) {
      const own = marks.of(key);
      const group = found.group.map(marks.of);
      // 一覧に戻ったか、人が閉じたか、開いたときにもう済んでいた
      if (listed.has(key) || !open.has(key) || group.some(({ settledAtOpen }) => settledAtOpen === true)) {
        gone.current.delete(key);
        continue;
      }
      found.isOwn ||= group.some(isAnsweredHere);
      found.approval ??= own.settled;
      const lines = outcomeOf(found, own, isFresh, io.clock.epochMs());
      if (lines === null) {
        void readResult(found);
        continue;
      }
      gone.current.delete(key);
      closed.push(closeSettled(found, own, group, lines, i18n, io.auth.current()?.userId ?? null, close));
    }
    if (closed.length === 0) return;
    const fresh = closed.map((one) => messageOf(one, i18n));
    messages.current = [...messages.current.filter(({ kind }) => !fresh.some((message) => message.kind === kind)), ...fresh];
    store.sync([SCOPE], messages.current);
  });

  // 640 px 未満で一覧へ戻ったら、詳細と一緒に消えたフォーカスを、一覧の本文へ移す
  useEffect(() => {
    if (!focusesList.current || itemOf(here) !== null) return;
    focusesList.current = false;
    if (document.activeElement === document.body) focusMain(document);
  }, [here]);
  return null;
}
