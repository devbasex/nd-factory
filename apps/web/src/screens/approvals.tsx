import { type ReactNode, type RefObject, useContext, useEffect, useRef, useState } from "react";
import type { RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { PANED_MEDIA } from "../ui/panels.ts";
import { StatusBadge } from "../ui/status-badge.tsx";
import { AnswerProjectContext, ProjectHead, type ShownProject } from "./shared/shown-project.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { useMedia } from "./documents/media.ts";
import { isByFocus, isWaitingList } from "./frame/dock-places.ts";
import { approvalIdOf } from "./frame/bell-items.ts";
import { DetailTabContext } from "./frame/detail-tab.ts";
import type { AskedQuestion } from "./local/chunks.ts";
import { SessionFeedContext } from "./local/session-feed.ts";
import { DetailMarksContext, useDropMark } from "./shared/detail-marks.ts";
import { KeptText } from "./shared/kept-text.tsx";
import { useNoticeRead } from "./shared/notice-read.ts";
import { BackLink, usePlace } from "./shared/place.tsx";
import { ApprovalWaiting, ConversationLink, ItemWaiting } from "./waiting-detail.tsx";
import { ApprovalsNotices, type Entry, MalformedAsks, type ProjectsSource, useWaitingList, WaitingList } from "./waiting-list.tsx";

// R16 承認待ち・問い合わせ。自分の答えを待つものを、すべてのセッションとプロジェクトから 1 か所に集め、その場で答える
// （docs/nd-factory/detail/web-navigation.md の「承認待ち・問い合わせ」）。一覧の読み出し・並び・行は、サイドバーと同じ部品（waiting-list.tsx）を使う

export type ApprovalsScreenProps = RouteScreenProps<"R16"> & { projects: ProjectsSource };

/** 640 px 以上では、一覧をサイドバーに出し、選んだ行の材料だけを描く。行の指定が無ければ、一覧から選ぶ案内を出す。640 px 未満では、一覧と材料を 1 つずつ描く */
export function ApprovalsScreen(props: ApprovalsScreenProps) {
  const paned = useMedia(PANED_MEDIA);
  return paned && isWaitingList(usePlace()) ? <ChooseWaiting /> : <WaitingScreen {...props} paned={paned} />;
}

/** 答えた標準の質問の行を、答えの欄を閉じた形にする。質問でなければ null */
function closedQuestion(entry: Entry): Entry | null {
  const { item } = entry;
  return item?.about.type === "question" ? { ...entry, item: { ...item, about: { ...item.about, openQuestions: [] } } } : null;
}

function ChooseWaiting() {
  const { t } = useI18n();
  const { bell } = useContext(SessionFeedContext);
  return (
    <>
      <TopBar title={t("routes.approvals.title")} />
      <p className="nd-note" data-guide="choose">
        {t(bell?.length === 0 ? "screens.approvals.empty.waiting" : "screens.approvals.detail.choose")}
      </p>
    </>
  );
}

type WaitingListState = ReturnType<typeof useWaitingList>;
type Notice = { text: string; at: string };

/** 答えた行の扱い。知らせを出し、答えた標準の質問を残し、一覧を読み直す */
function useSettled({ read, feed, answered, setAnswered, textOf }: WaitingListState, detail: RefObject<HTMLElement | null>) {
  const { t } = useI18n();
  const marks = useContext(DetailMarksContext);
  // 答えた標準の質問。質問が閉じて一覧から消えても、送った答えを出し続ける（承認は useWaitingList が残す）
  const [sent, setSent] = useState<Entry | null>(null);
  // 答えた知らせ。at は知らせを出す行で、ほかの行か一覧へ移ったら出さない
  const [notice, setNotice] = useState<Notice | null>(null);
  const settle = (entry: Entry, message: MessageKey) => {
    marks.noted(entry.key, message);
    setAnswered(new Map(answered).set(entry.key, entry.mark));
    read.reload();
    feed.reload();
    // 答えた行の結果と知らせを出したまま残す。次の行に替えると、続けて押したときに読んでいない依頼へ答える
    setNotice({ text: t(message, { title: textOf(entry) }), at: entry.key });
    setSent(closedQuestion(entry));
    // 押したボタンは消えるので、フォーカスを詳細に留める。ほかの所を使っている間（ほかの端末で答えたとき）は奪わない
    const active = document.activeElement;
    if (active === document.body || detail.current?.contains(active)) detail.current?.focus({ preventScroll: true });
  };
  return { sent, notice, closeNotice: () => setNotice(null), settle };
}

/** 詳細に出す行。一覧から消えた、答えた標準の質問（sent）も出す */
function useShownEntry({ selected, selectedKey }: WaitingListState, sent: Entry | null, paned: boolean) {
  // 一覧に残っている間に見られなくなった依頼。題も材料も出さない
  const [denied, setDenied] = useState(false);
  return {
    selected: paned && denied ? null : (selected ?? (sent?.key === selectedKey ? sent : null)),
    deny: () => setDenied(true),
  };
}

/**
 * 選んだ行の材料へフォーカスを移し、初めて開いたときは頭から見せる。開いている行を一覧でもう一度選んだときも移す。
 * 詳細の中のリンク（資料のタブなど）で URL が変わったときと、タブを選んだだけのとき、覚えた配置で開き直したときは動かさない。
 * 行を一度でも出したかの印を返す
 */
function useDetailFocus(opened: string | null, paned: boolean, detail: RefObject<HTMLElement | null>): RefObject<boolean> {
  const place = usePlace();
  const shownKey = useRef<string | null>(null);
  const everShown = useRef(false);
  useEffect(() => {
    const first = shownKey.current !== opened;
    shownKey.current = opened;
    if (opened === null) return;
    everShown.current = true;
    if ((paned && isByFocus(place)) || detail.current?.contains(document.activeElement) === true) return;
    detail.current?.focus({ preventScroll: true });
    if (first) detail.current?.scrollIntoView?.({ block: "start" });
  }, [opened, place.key]);
  return everShown;
}

/** 一覧に無い依頼（答え済みの依頼など）。会話の資料の URL からも開けるので、640 px 以上では、一覧を読み終えたら依頼を 1 件読んで出す */
function useUnlisted({ read, feed, selectedKey }: WaitingListState, selected: Entry | null, paned: boolean) {
  const listed = read.kind !== "loading" && (feed.bell !== null || feed.kind !== "loading");
  const [title, setTitle] = useState<string | null>(null);
  const [unfound, setUnfound] = useState(false);
  return {
    id: paned && selected === null && selectedKey !== null && listed ? approvalIdOf(selectedKey) : null,
    // 読めていない間は、もう待っていないと言わない
    reading: feed.bell === null || read.kind === "loading",
    title,
    unfound,
    onRead: (found: { title: string | null; missing: boolean }) => {
      setTitle(found.title);
      setUnfound(found.missing);
    },
  };
}
type Unlisted = ReturnType<typeof useUnlisted>;

/** タブの題と、開いた行が無いことをタブへ知らせる。一度出した行は、答えるか期限が過ぎて一覧から消えても、今の状態を出したまま残す */
function useTabNotice(selectedTitle: string | null, unlisted: Unlisted, everShown: RefObject<boolean>): void {
  const tab = useContext(DetailTabContext);
  const title = selectedTitle ?? unlisted.title;
  useEffect(() => {
    tab?.named(title);
  }, [title]);
  const gone = unlisted.id === null ? selectedTitle === null && !unlisted.reading && !everShown.current : unlisted.unfound;
  useEffect(() => {
    if (gone) tab?.gone();
  }, [gone]);
}

function WaitingScreen({ client, io, frame, projects, paned }: ApprovalsScreenProps & { paned: boolean }) {
  const { t } = useI18n();
  const list = useWaitingList({ client, io, projects, keep: "approvals" });
  const { questions, selectedKey, hrefOf, textOf } = list;
  const detail = useRef<HTMLElement>(null);
  const { sent, notice, closeNotice, settle } = useSettled(list, detail);
  const { selected, deny } = useShownEntry(list, sent, paned);
  const selectedTitle = selected === null ? null : textOf(selected);
  // 通知から開いた（?item=…&notice=…）ら、その通知を既読にする
  useNoticeRead(client, io);
  const { pathname } = usePlace();
  const everShown = useDetailFocus(selected?.key ?? null, paned, detail);
  const unlisted = useUnlisted(list, selected, paned);
  useTabNotice(selectedTitle, unlisted, everShown);
  const marks = useContext(DetailMarksContext);
  useDropMark(selectedKey);
  useEffect(() => {
    if (selectedKey !== null && selectedTitle !== null) marks.named(selectedKey, selectedTitle);
  }, [marks, selectedKey, selectedTitle]);

  const back = paned ? null : <BackLink to={{ pathname, search: hrefOf(null) }} text={t("screens.approvals.detail.backShort")} label={t("screens.approvals.detail.back")} />;
  const stateBody = unlisted.id === null ? list.stateBody(selectedKey === null) : null;
  return (
    <>
      <TopBar title={t("routes.approvals.title")} />
      <ApprovalsNotices failedAt={list.failedAt} unreadProjects={list.unreadProjects} />
      {/* 640 px 以上では、サイドバーの一覧の上に出す */}
      {paned || selectedKey !== null ? null : <MalformedAsks />}
      <AnsweredNotice notice={notice} selectedKey={selectedKey} onClose={closeNotice} />
      {stateBody ?? (
        <div className="nd-waiting" data-state="rows" data-selected={selectedKey !== null}>
          {paned ? null : (
            <div className="nd-waiting-list">
              <WaitingList list={list} onOpen={closeNotice} />
            </div>
          )}
          {selectedKey === null ? null : (
            <section ref={detail} tabIndex={-1} className="nd-waiting-detail" aria-label={selectedTitle ?? t(unlisted.id === null ? "screens.approvals.detail.gone" : "routes.approvals.title")} data-part="detail">
              {selected === null ? (
                <>
                  {back}
                  <UnlistedDetail client={client} io={io} frame={frame} detailKey={selectedKey} unlisted={unlisted} projectOf={list.projectOfApproval} onSettled={list.read.reload} />
                </>
              ) : (
                <div key={selected.key}>
                  <WaitingDetail client={client} io={io} frame={frame} entry={selected} text={textOf(selected)} project={list.projectOf(selected.origin)} back={back} asked={questions.get(selected.key) ?? []} onAnswered={(message) => settle(selected, message)} onMissing={deny} />
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </>
  );
}

// 答えた知らせ。答えた行を開いている間だけ出す
function AnsweredNotice({ notice, selectedKey, onClose }: { notice: Notice | null; selectedKey: string | null; onClose: () => void }) {
  const { t } = useI18n();
  if (notice === null || notice.at !== selectedKey) return null;
  return (
    <p className="nd-note" role="status" data-part="answered-notice">
      {notice.text}
      <Button onClick={onClose}>{t("common.close")}</Button>
    </p>
  );
}

// 一覧に無い行の中身。読んだ依頼か、もう待っていないこと
function UnlistedDetail({ client, io, frame, detailKey, unlisted, projectOf, onSettled }: Pick<ApprovalsScreenProps, "client" | "io" | "frame"> & { detailKey: string; unlisted: Unlisted; projectOf: WaitingListState["projectOfApproval"]; onSettled: () => void }) {
  const { t } = useI18n();
  const marks = useContext(DetailMarksContext);
  const gone = unlisted.id === null && !unlisted.reading;
  useEffect(() => {
    if (gone) marks.opened(detailKey, true);
  }, [marks, detailKey, gone]);
  if (unlisted.id === null) {
    return (
      <>
        <p>{t(gone ? "screens.approvals.detail.gone" : "common.loading")}</p>
        {gone ? <KeptText detailKey={detailKey} /> : null}
      </>
    );
  }
  return (
    <ApprovalWaiting
      key={unlisted.id}
      client={client}
      io={io}
      frame={frame}
      approvalId={unlisted.id}
      onSettled={onSettled}
      missing={<p data-state="notFound">{t("screens.approvals.detail.gone")}</p>}
      onRead={unlisted.onRead}
      projectOf={projectOf}
    />
  );
}

type WaitingDetailProps = Pick<ApprovalsScreenProps, "client" | "io" | "frame"> & { entry: Entry; text: string; project: ShownProject; back: ReactNode; asked: readonly AskedQuestion[]; onAnswered: (message: MessageKey) => void; onMissing: () => void };

// 選んだ行の材料と答えの欄
function WaitingDetail({ client, io, frame, entry, text, project, back, asked, onAnswered, onMissing }: WaitingDetailProps) {
  const { t } = useI18n();
  return (
    <AnswerProjectContext value={project}>
      <ProjectHead project={project} />
      {/* 選んだ行と同じ印と問いの 1 文を先頭に出し、一覧のどの行の詳細かが見て分かるようにする。承認の依頼は、この下に資料が自分の題を出す */}
      <div className="nd-back-head">
        {back}
        <h2 className="nd-waiting-head" data-part="detail-head">
          <StatusBadge {...entry.badge} />
          <span>{text}</span>
        </h2>
      </div>
      {/* 確かめられない依頼は回答できないので、回答を促す文を出さない。理由は答えの欄の所に出る */}
      {entry.unconfirmed === null ? <p className="nd-note">{t(entry.blocks)}</p> : null}
      {entry.approval !== null ? (
        <ApprovalWaiting client={client} io={io} frame={frame} approvalId={entry.approval.id} projectId={entry.approval.projectId} onSettled={() => onAnswered("screens.approvals.notes.answered")} onRead={({ missing }) => void (missing && onMissing())} />
      ) : entry.item !== null ? (
        <ItemWaiting client={client} io={io} item={entry.item} asked={asked} onSent={() => onAnswered("screens.approvals.notes.sent")} onDismissed={() => onAnswered("screens.approvals.notes.dismissed")} onAnswered={onAnswered} />
      ) : null}
      {/* 認証の依頼は、待っているセッションの名前から、それぞれの会話を開く */}
      <ConversationLink place={entry.kind === "auth" ? null : (entry.item?.place ?? null)} />
    </AnswerProjectContext>
  );
}
