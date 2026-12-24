import { useContext, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import type { RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { PANED_MEDIA } from "../ui/panels.ts";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { useMedia } from "./documents/media.ts";
import { isByFocus, isWaitingList } from "./frame/dock-places.ts";
import { approvalIdOf } from "./frame/bell-items.ts";
import { DetailTabContext } from "./frame/detail-tab.ts";
import type { AskedQuestion } from "./local/chunks.ts";
import { SessionFeedContext } from "./local/session-feed.ts";
import { useNoticeRead } from "./shared/notice-read.ts";
import { SearchLink, usePlace } from "./shared/place.tsx";
import { ApprovalWaiting, ConversationLink, ItemWaiting } from "./waiting-detail.tsx";
import { ApprovalsNotices, type Entry, type ProjectsSource, useWaitingList, WaitingList } from "./waiting-list.tsx";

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

function WaitingScreen({ client, io, frame, projects, paned }: ApprovalsScreenProps & { paned: boolean }) {
  const { t } = useI18n();
  const list = useWaitingList({ client, io, projects, keep: "approvals" });
  const { read, feed, shownWaiting, questions, answered, setAnswered, selectedKey, hrefOf, textOf } = list;
  // 640 px 以上で答えた標準の質問。質問が閉じて一覧から消えても、送った答えを出し続ける（承認は useWaitingList が残す）
  const [sent, setSent] = useState<Entry | null>(null);
  // 一覧に残っている間に見られなくなった依頼。題も材料も出さない
  const [denied, setDenied] = useState(false);
  const selected = paned && denied ? null : (list.selected ?? (paned && sent?.key === selectedKey ? sent : null));
  // 通知から開いた（?item=…&notice=…）ら、その通知を既読にする
  useNoticeRead(client, io);
  const place = usePlace();
  const { pathname } = place;
  const navigate = useNavigate();
  // 答えた知らせ。at は知らせを出す行（一覧なら null）で、サイドバーからほかの行を開いたら出さない
  const [notice, setNotice] = useState<{ text: string; at: string | null } | null>(null);
  // 選んだ行が最後に並んでいたときの並び。一覧の読み直しは答えの確定より先に届くことがあり、そのときは答えた行がもう並んでいない
  const lastOrder = useRef<readonly string[]>([]);
  if (shownWaiting.some((row) => row.key === selectedKey)) lastOrder.current = shownWaiting.map((row) => row.key);
  const detail = useRef<HTMLElement>(null);
  const settle = (entry: Entry, message: MessageKey) => {
    const marks = new Map(answered).set(entry.key, entry.mark);
    setAnswered(marks);
    read.reload();
    feed.reload();
    const text = t(message, { title: textOf(entry) });
    // 640 px 以上では、答えた行の結果と知らせを出したまま残す。次の行に替えると、続けて押したときに読んでいない依頼へ答える
    if (paned) {
      setNotice({ text, at: entry.key });
      setSent(closedQuestion(entry));
      // 押したボタンは消えるので、フォーカスを詳細に留める。ほかの所を使っている間（ほかの端末で答えたとき）は奪わない
      const active = document.activeElement;
      if (active === document.body || detail.current?.contains(active)) detail.current?.focus({ preventScroll: true });
      return;
    }
    // 640 px 未満では、次の行へ進む。下に無ければ上の行、どちらも無ければ一覧に戻る
    const order = lastOrder.current;
    const index = order.indexOf(entry.key);
    const left = (key: string) => key !== entry.key && shownWaiting.some((row) => row.key === key && marks.get(key) !== row.mark);
    const next = index < 0 ? undefined : (order.slice(index + 1).find(left) ?? order.slice(0, index).findLast(left));
    setNotice({ text, at: next ?? null });
    void navigate({ pathname, search: hrefOf(next ?? null) }, { replace: true });
  };
  const opened = selected?.key ?? null;
  // 選んだ行の材料へフォーカスを移し、初めて開いたときは頭から見せる。開いている行を一覧でもう一度選んだときも移す。
  // 詳細の中のリンク（資料のタブなど）で URL が変わったときと、タブを選んだだけのとき、覚えた配置で開き直したときは動かさない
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

  // 一覧に無い依頼（答え済みの依頼など）も、会話の資料の URL から開けるので、640 px 以上では、一覧を読み終えたら依頼を 1 件読んで出す
  const listed = read.kind !== "loading" && (feed.bell !== null || feed.kind !== "loading");
  const [readTitle, setReadTitle] = useState<string | null>(null);
  const [unfound, setUnfound] = useState(false);
  const unlistedId = paned && selected === null && selectedKey !== null && listed ? approvalIdOf(selectedKey) : null;
  // 読めていない間は、もう待っていないと言わない
  const reading = feed.bell === null || read.kind === "loading";
  const unlisted =
    unlistedId === null ? (
      <p>{t(reading ? "common.loading" : "screens.approvals.detail.gone")}</p>
    ) : (
      <ApprovalWaiting
        key={unlistedId}
        client={client}
        io={io}
        frame={frame}
        approvalId={unlistedId}
        onSettled={read.reload}
        missing={<p data-state="notFound">{t("screens.approvals.detail.gone")}</p>}
        onRead={({ title, missing }) => {
          setReadTitle(title);
          setUnfound(missing);
        }}
      />
    );
  // タブの題と、開いた行が無いことをタブへ知らせる。一度出した行は、答えるか期限が過ぎて一覧から消えても、今の状態を出したまま残す
  const tab = useContext(DetailTabContext);
  const title = selected !== null ? textOf(selected) : readTitle;
  useEffect(() => {
    tab?.named(title);
  }, [title]);
  const gone = unlistedId === null ? selected === null && !reading && !everShown.current : unfound;
  useEffect(() => {
    if (gone) tab?.gone();
  }, [gone]);

  let body = unlistedId === null ? list.stateBody(selectedKey === null) : null;
  if (body === null) {
    body = (
      <div className="nd-waiting" data-state="rows" data-selected={selectedKey !== null}>
        {paned ? null : (
          <div className="nd-waiting-list">
            <WaitingList list={list} onOpen={() => setNotice(null)} />
          </div>
        )}
        {selectedKey === null ? null : (
          <section ref={detail} tabIndex={-1} className="nd-waiting-detail" aria-label={selected !== null ? textOf(selected) : t(unlistedId === null ? "screens.approvals.detail.gone" : "routes.approvals.title")} data-part="detail">
            {paned ? null : (
              <p>
                <SearchLink className="nd-link-block" search={hrefOf(null)}>
                  {t("screens.approvals.detail.back")}
                </SearchLink>
              </p>
            )}
            {selected === null ? (
              unlisted
            ) : (
              <div key={selected.key}>
                <WaitingDetail client={client} io={io} frame={frame} entry={selected} text={textOf(selected)} asked={questions.get(selected.key) ?? []} onAnswered={(message) => settle(selected, message)} onMissing={() => setDenied(true)} />
              </div>
            )}
          </section>
        )}
      </div>
    );
  }

  return (
    <>
      <TopBar title={t("routes.approvals.title")} />
      <ApprovalsNotices failedAt={list.failedAt} unreadProjects={list.unreadProjects} />
      {notice === null || notice.at !== selectedKey ? null : (
        <p className="nd-note" role="status" data-part="answered-notice">
          {notice.text}
          <Button onClick={() => setNotice(null)}>{t("common.close")}</Button>
        </p>
      )}
      {body}
    </>
  );
}

type WaitingDetailProps = Pick<ApprovalsScreenProps, "client" | "io" | "frame"> & { entry: Entry; text: string; asked: readonly AskedQuestion[]; onAnswered: (message: MessageKey) => void; onMissing: () => void };

// 選んだ行の材料と答えの欄
function WaitingDetail({ client, io, frame, entry, text, asked, onAnswered, onMissing }: WaitingDetailProps) {
  const { t } = useI18n();
  return (
    <>
      {/* 選んだ行と同じ印と問いの 1 文を先頭に出し、一覧のどの行の詳細かが見て分かるようにする。承認の依頼は、この下に資料が自分の題を出す */}
      <h2 className="nd-waiting-head" data-part="detail-head">
        <StatusBadge {...entry.badge} />
        <span>{text}</span>
      </h2>
      <p className="nd-note">{t(entry.blocks)}</p>
      {entry.approval !== null ? (
        <ApprovalWaiting client={client} io={io} frame={frame} approvalId={entry.approval.id} projectId={entry.approval.projectId} onSettled={() => onAnswered("screens.approvals.notes.answered")} onRead={({ missing }) => void (missing && onMissing())} />
      ) : entry.item !== null ? (
        <ItemWaiting client={client} io={io} item={entry.item} asked={asked} onSent={() => onAnswered("screens.approvals.notes.sent")} onDismissed={() => onAnswered("screens.approvals.notes.dismissed")} />
      ) : null}
      <ConversationLink place={entry.item?.place ?? null} />
    </>
  );
}
