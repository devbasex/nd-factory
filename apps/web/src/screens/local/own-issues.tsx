import { type CollisionDetector, defaultCollisionDetection, pointerIntersection } from "@dnd-kit/collision";
import { useDragDropMonitor, useDraggable, useDroppable } from "@dnd-kit/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { reasonKey } from "../../i18n/translate.ts";
import { Button, Icon } from "../../ui/button.tsx";
import { IssueRef, issueRefText } from "../../ui/github-ref.tsx";
import { Menu, MenuGroup, MenuItem } from "../../ui/menu.tsx";
import { NARROW_MEDIA, useMedia } from "../documents/media.ts";
import { usePollWhile } from "../shared/poll.ts";
import { refusalNextOf } from "../shared/refusal-next.ts";
import { OpenStep, RefusalNextStep } from "../shared/refusal-next-step.tsx";
import { RemainingNote } from "../shared/truncated-note.tsx";
import { AddAskDialog, isPlanned, type OwnAdd, type OwnIssue, type OwnIssues, type OwnKind, ownKey, type QueueAdds } from "./queue-adds.tsx";
import type { QueueEntry, SessionQueue } from "./queue-view.ts";

// 進捗のパネルの「自分のIssue / Ticket」と「自分が起票したIssue / Ticket」（#3063）のカードと、着手前の順番待ちに出す「計画に入れています」の行（#2616。
// docs/nd-factory/detail/local-conversation.md の「自分のIssue / Ticket」）。読むのは、カードを開いている間だけ

/** nd ランタイムが読み終えるのを待つ間に、読み直す間隔（ミリ秒） */
const READ_POLL_MS = 3_000;
/** 着手前のカード全体の、落とす先としての優先度。中の順番待ちの行（2）を先に当てる */
const ZONE_PRIORITY = 1;

const refTextOf = ({ number, tracker }: Pick<OwnAdd, "number" | "tracker">): string => issueRefText(number, tracker === "redmine" ? { url: null } : null);
const isSameGithub = (a: string | null, b: string): boolean => a?.toLowerCase() === b.toLowerCase();

/** ドラッグの種類。落とした位置はリポジトリの中の順なので、行が受けるのは同じリポジトリの Issue だけ */
export const ownDragType = (github: string | null): string => `own:${github?.toLowerCase() ?? ""}`;
type OwnDrag = { issue: OwnIssue; tracker: OwnAdd["tracker"] };
type DragSource = { readonly data: Readonly<Record<string, unknown>> };
const ownDragOf = (source: DragSource | null): OwnDrag | null => (source?.data["own"] as OwnDrag | undefined) ?? null;

/** 順番待ちの行の当たり判定。自分の Issue は、マウスの指す行だけに当てる。引いている行の枠で当てると、見出しに落としても重なった行に入るため */
export const rowCollision: CollisionDetector = (input) => (ownDragOf(input.dragOperation.source) === null ? defaultCollisionDetection(input) : pointerIntersection(input));

/** 番号のリンク。行き先は、読んだ結果の URL（GitHub か Redmine） */
function OwnRef({ issue, name }: { issue: OwnIssue; name: string }) {
  return (
    <a className="nd-inline" href={issue.url} target="_blank" rel="noopener noreferrer">
      {name}
    </a>
  );
}

/** 開いている間だけ読む。閉じても、最後に読めた値は残す。読み直しは API が 5 分覚えた結果で返る */
function useOwnRead({ load, io }: Pick<QueueAdds, "load" | "io">, kind: OwnKind, open: boolean) {
  const [value, setValue] = useState<OwnIssues | null>(null);
  // 読めなかった理由。reason は API が断った理由で、届かなければ null
  const [failed, setFailed] = useState<{ reason: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);
  const read = async (refresh: boolean) => {
    latest.current += 1;
    const turn = latest.current;
    setLoading(true);
    const next = await load(kind, refresh);
    // 後から始めた読み出しの結果を、前のもので上書きしない
    if (turn !== latest.current) return;
    setLoading(false);
    setFailed("item" in next ? null : next);
    if ("item" in next) setValue(next.item);
  };
  useEffect(() => {
    if (open) void read(false);
    // read は描くたびに作り直す。読むのは開いたときだけ
  }, [open]);
  usePollWhile(() => void read(false), open && value?.reading === true, READ_POLL_MS, io);
  return { value, failed, reading: loading || value?.reading === true, refresh: () => void read(true) };
}

/** 読めなかった理由のうち、次の一手を持つものの理由のコード */
const READ_REASONS: Readonly<Partial<Record<NonNullable<OwnIssues["problem"]>, string>>> = { not_linked: "github_not_linked", runtime_outdated: "runtime_outdated", machine_offline: "machine_offline" };

type CardsProps = { own: QueueAdds; queue: SessionQueue | null };

/** 自分が担当のもののカードと、自分が起票して担当でないもののカード。頼みの様子は 1 つなので、聞くダイアログも 1 つだけ出す */
export function OwnIssuesCards(props: CardsProps) {
  return (
    <>
      <OwnIssuesCard kind="own" {...props} />
      <OwnIssuesCard kind="authored" {...props} />
      <AddAskDialog own={props.own} />
    </>
  );
}

/** 読んだ結果のうち、カードに出す分。初めて読み終えるまでと、読めなかったときは null */
const shownOf = (value: OwnIssues | null): OwnIssues | null => (value === null || value.problem !== null || (value.reading && value.read_at === null) ? null : value);

/** カードに出す Issue。計画に入ったものと、着手前に「計画に入れています」と出しているものは出さない */
function issuesHere(found: OwnIssues | null, adds: ReadonlyMap<string, OwnAdd>, queue: SessionQueue | null): OwnIssue[] {
  const isPlacing = (add: OwnAdd | undefined): boolean => add?.state === "waiting" && add.how.kind === "plan";
  return (found?.issues ?? []).filter((issue) => !isPlanned(queue, issue) && !isPlacing(adds.get(ownKey(issue))));
}

/** 見出しに出す件数。読んでいない分があると分かっていれば + を付ける */
function countText(found: OwnIssues, listed: number): string {
  const rests = found.repositories.flatMap(({ rest }) => rest ?? []);
  const total = rests.reduce((sum, { count }) => sum + count, listed);
  return `${total}${found.repositories_rest !== undefined || rests.some((rest) => rest.at_least) ? "+" : ""}`;
}

/** カード 1 枚。閉じて始め、開いたときに初めて読む。読む前は件数を出さない */
function OwnIssuesCard({ kind, own, queue }: CardsProps & { kind: OwnKind }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const read = useOwnRead(own, kind, open);
  const summary = useRef<HTMLElement>(null);
  const adds = new Map(own.adds.map((add) => [add.key, add]));
  const found = shownOf(read.value);
  const issues = issuesHere(found, adds, queue);
  const label = t(`local.queue.own.card.${kind}`);
  return (
    <section className="nd-queue-card" data-card={kind} data-later="" aria-label={label}>
      <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary ref={summary}>
          <span data-part="card-name">
            {label}
            {found === null ? null : (
              <>
                {" "}
                <span className="nd-note" data-part="own-count">{countText(found, issues.length)}</span>
              </>
            )}
          </span>
        </summary>
        {open ? (
          <>
            {/* 見出しの行に重ねて置く。summary の中に置くと、押したときにカードも閉じる */}
            <div className="nd-own-refresh">
              <Button busy={read.reading} onClick={read.refresh} data-control="own-refresh">
                {t("local.queue.own.refresh")}
              </Button>
            </div>
            <p className="nd-note" data-part="group-note">
              {t(`local.queue.own.note.${kind}`)}
            </p>
            <OwnReadState read={read} isListed={found !== null} machineId={own.machineId} />
            {found === null ? null : <Repositories kind={kind} found={found} issues={issues} own={own} adds={adds} onPlaced={() => summary.current?.focus()} />}
            <RemainingNote
              remaining={found?.repositories_rest}
              all={
                <>
                  {t("local.queue.own.repositoriesRest")}{" "}
                  <a className="nd-inline" href={ALL_ISSUES[kind]} target="_blank" rel="noopener noreferrer">
                    {t("local.queue.own.readAll")}
                  </a>
                </>
              }
            />
          </>
        ) : null}
      </details>
    </section>
  );
}

/** 読んでいることと、読めなかった理由とその次の一手。済んだら「更新」で読み直す */
function OwnReadState({ read: { value, failed, reading }, isListed, machineId }: { read: Pick<ReturnType<typeof useOwnRead>, "value" | "failed" | "reading">; isListed: boolean; machineId: QueueAdds["machineId"] }) {
  const { t } = useI18n();
  const problem = value?.problem ?? null;
  const reason = failed?.reason ?? (problem === null ? null : (READ_REASONS[problem] ?? null));
  const unread = reason === null ? null : refusalNextOf(reason, { machineId });
  return (
    <>
      {reading ? (
        // 一覧が出ている間の読み直しは、行を動かさないよう読み上げだけで知らせる。目には「更新」の薄い表示で分かる
        <p className={isListed ? "nd-visually-hidden" : "nd-note"} role="status" data-part="own-reading">
          {t("local.queue.own.reading")}
        </p>
      ) : null}
      {failed === null ? null : (
        <p className="nd-note" role="alert" data-part="own-failed">
          {t(failed.reason === null ? "local.queue.own.failed" : reasonKey(failed.reason))}
        </p>
      )}
      {problem === null ? null : (
        <p className="nd-note" role="alert" data-part="own-problem">
          {t(`local.queue.own.problem.${problem}`)}
        </p>
      )}
      {unread === null ? null : (
        <p data-part="own-next">
          <OpenStep next={unread} />
        </p>
      )}
    </>
  );
}

type RowsProps = { own: QueueAdds; adds: ReadonlyMap<string, OwnAdd>; onPlaced: () => void };

/** GitHub の、すべてのリポジトリの自分の Issue の一覧。見る人の GitHub の権限で開くので、リポジトリの名前を入れない */
const ALL_ISSUES: Readonly<Record<OwnKind, string>> = {
  own: "https://github.com/issues/assigned",
  authored: "https://github.com/issues/created",
};

/** リポジトリごとの行。並びは、最も新しく更新された Issue を持つリポジトリから */
function Repositories({ kind, found, issues, ...rest }: { kind: OwnKind; found: OwnIssues; issues: readonly OwnIssue[] } & RowsProps) {
  const { t } = useI18n();
  const order = [...new Set(issues.map(({ github }) => github.toLowerCase()))];
  const rank = (github: string): number => (order.includes(github.toLowerCase()) ? order.indexOf(github.toLowerCase()) : order.length);
  const shown = found.repositories
    .map((repository) => ({ ...repository, issues: issues.filter(({ github }) => isSameGithub(github, repository.github)) }))
    .filter((repository) => repository.issues.length > 0 || repository.rest !== undefined || repository.unread !== undefined)
    .sort((a, b) => rank(a.github) - rank(b.github));
  if (shown.length === 0) {
    return (
      <p className="nd-note" data-part="card-empty">
        {t(`local.queue.own.empty.${kind}`)}
      </p>
    );
  }
  return (
    <ul className="nd-local-rows">
      {shown.map(({ github, tracker, unread, rest: more, issues: rows }) => (
        <li key={github} className="nd-queue-repo" data-part="own-repo" data-repo={github}>
          <RepoHead github={github} reason={rows.map(({ reason }) => reason).find(isRepoReason) ?? null} />
          {unread === undefined ? null : (
            <p className="nd-note nd-queue-more" data-part="own-unread">
              {t(`local.queue.own.unread.${unread}`)}
            </p>
          )}
          <ul className="nd-local-rows" aria-label={github}>
            {rows.map((issue) => (
              <OwnRow key={ownKey(issue)} issue={issue} tracker={tracker?.kind ?? "github"} {...rest} />
            ))}
            {more === undefined ? null : (
              <li className="nd-note nd-queue-more" data-part="own-more">
                <a className="nd-inline" href={more.url} target="_blank" rel="noopener noreferrer">
                  {t(more.at_least ? "local.queue.own.restAtLeast" : "local.queue.own.rest", { count: more.count })}
                </a>
              </li>
            )}
          </ul>
        </li>
      ))}
    </ul>
  );
}

type Reason = NonNullable<OwnIssue["reason"]>;
type RepoReason = Exclude<Reason, "out_of_scope">;
/** リポジトリの全体に当てはまる理由か。行ごとに出さず、リポジトリの名前の横に 1 回だけ出す */
const isRepoReason = (reason: Reason | null): reason is RepoReason => reason !== null && reason !== "out_of_scope";

/** リポジトリの名前と、その全体に当てはまる、計画に無い理由の短いラベル */
function RepoHead({ github, reason }: { github: string; reason: RepoReason | null }) {
  const { t } = useI18n();
  return (
    <div className="nd-note nd-own-repo">
      <span data-part="repo-name" title={github}>
        {github}
      </span>
      {reason === null ? null : (
        <span className="nd-queue-tag" data-part="own-repo-reason">
          {t(`local.queue.own.reason.${reason}`)}
        </span>
      )}
    </div>
  );
}

/** 頼みの途中か失敗の知らせ。short は行のラベル、full は「⋯」のメニューと読み上げに出す全文 */
type Notice = { role: "status" | "alert"; short: string; full: string };
function useNotice(): (add: OwnAdd | undefined) => Notice | null {
  const { t } = useI18n();
  return (add) => {
    if (add?.state === "waiting") return { role: "status", short: t("local.queue.own.state.running"), full: t("local.queue.own.running") };
    if (add?.state === "absent") return { role: "status", short: t("local.queue.own.state.absent"), full: t("local.queue.own.absent") };
    if (add?.state !== "failed") return null;
    const reason = add.problem ?? t("local.queue.own.unknown");
    // 待てば空く上限は、失敗と出さない。頼んだ Issue は元の行に残り、「同じ内容でもう一度」で送れる（#3687）
    if (add.next?.kind === "wait") return { role: "status", short: t("local.queue.own.state.full"), full: t("local.queue.own.full", { reason }) };
    return { role: "alert", short: t("local.queue.own.state.failed"), full: t(add.how.kind === "plan" ? "local.queue.own.addFailed" : "local.queue.own.runFailed", { reason }) };
  };
}

/** 題の右の短いラベル。読み上げには、ラベルの代わりに知らせの全文を渡す */
function NoticeLabel({ notice: { role, short, full } }: { notice: Notice }) {
  return (
    <span className="nd-note nd-own-state" role={role} title={full} data-part="own-state">
      <span aria-hidden="true">{short}</span>
      <span className="nd-visually-hidden">{full}</span>
    </span>
  );
}

/** 1 件。どの行も 1 行に収め、知らせの全文と計画に無い理由は「⋯」の中に出す（#2714）。左端の持ち手で着手前へドラッグするか、「⋯」から計画に入れる。計画から外したリポジトリでは 1 件だけ実行し、ドラッグは受けない */
function OwnRow({ issue, tracker, own, adds, onPlaced }: OwnDrag & RowsProps) {
  const { t } = useI18n();
  const narrow = useMedia(NARROW_MEDIA);
  const add = adds.get(ownKey(issue));
  const name = refTextOf({ number: issue.number, tracker });
  const isOnce = issue.reason === "repo_left";
  const isRunning = add?.state === "waiting";
  const canDrag = !narrow && !isOnce && own.block === null;
  const { ref, handleRef, isDragging } = useDraggable({ id: `own:${ownKey(issue)}`, type: ownDragType(issue.github), disabled: !canDrag || own.sending, data: { own: { issue, tracker } satisfies OwnDrag } });
  const notice = useNotice()(add);
  // 担当者は、自分が起票したものだけに付く。ほかの人の担当を、気づかずに計画へ入れないため
  const assignees = issue.assignees?.join("・");
  const notes = [notice?.full, assignees ? t("local.queue.own.assignees", { names: assignees }) : undefined, issue.reason === "out_of_scope" ? t("local.queue.own.reason.out_of_scope") : undefined].filter((note) => note !== undefined);
  return (
    <>
      {/* 持ち手の無い行を登録すると、部品が行の全体を押せないボタンとして読み上げさせ、中の「⋯」も押せなくなる */}
      <li ref={canDrag ? ref : undefined} className="nd-local-row nd-run-row" data-own={ownKey(issue)} data-dragging={isDragging ? "true" : undefined}>
        {canDrag ? (
          // マウスだけの持ち手。キーボードと支援技術は「⋯」を使うので、読み上げにもフォーカスにも出さない
          <span ref={handleRef} className="nd-own-grip" data-part="own-grip" role="presentation" tabIndex={-1} aria-hidden="true">
            <Icon>
              <path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" />
            </Icon>
          </span>
        ) : null}
        <strong data-part="row-ref">
          <OwnRef issue={issue} name={name} />
        </strong>
        <span className="nd-own-title" title={issue.title}>
          {issue.title}
        </span>
        {assignees === undefined ? null : (
          <span className="nd-note nd-own-assignees" title={assignees} data-part="own-assignees">
            {assignees || t("local.queue.own.unassigned")}
          </span>
        )}
        {notice === null ? null : <NoticeLabel notice={notice} />}
        <Menu label="⋯" name={t("local.queue.own.menu", { name: `${name} ${issue.title}` })} className="nd-own-menu" closeOutside>
          {(close) => (
            <MenuGroup>
              <MenuItem
                icon={isOnce ? "resume" : "top"}
                data-control="own-add"
                disabled={own.sending || isRunning}
                reason={own.block === null ? null : t(`local.queue.own.block.${own.block}`)}
                notes={notes}
                onSelect={() => {
                  close();
                  own.add(issue, tracker, isOnce ? { kind: "run_once" } : { kind: "plan", before: null });
                  // 計画に入れた行は着手前へ移って消えるので、フォーカスをカードの見出しに残す
                  if (!isOnce) onPlaced();
                }}
              >
                {t(isOnce ? "local.queue.own.runOnce" : "local.queue.own.plan")}
              </MenuItem>
            </MenuGroup>
          )}
        </Menu>
      </li>
      {/* つながっていない間は、押しても送れないので出さない */}
      {add?.state !== "failed" || add.next === null || own.block !== null ? null : (
        <li data-part="own-refused">
          <p className={add.next.kind === "wait" ? "nd-note" : "nd-error"}>{add.problem}</p>
          <RefusalNextStep next={add.next} busy={own.sending} onAgain={() => own.add(issue, tracker, add.how)} />
        </li>
      )}
    </>
  );
}

/** 着手前のカードを、自分の Issue を落とす先にする。順番待ちの行に落とせばその前、ほかの所に落とせばそのリポジトリの末尾に入れる */
export function PlaceZone({ own, children }: { own: QueueAdds | null; children: ReactNode }) {
  const { ref, isDropTarget } = useDroppable({ id: "own-place", accept: (source: DragSource) => ownDragOf(source) !== null, collisionPriority: ZONE_PRIORITY, disabled: own === null, data: { before: null } });
  useDragDropMonitor({
    onDragEnd: ({ canceled, operation }) => {
      const drag = ownDragOf(operation.source);
      if (own === null || canceled || drag === null || operation.target === null) return;
      const before = operation.target.data["before"];
      own.add(drag.issue, drag.tracker, { kind: "plan", before: typeof before === "string" ? before : null });
    },
  });
  return (
    <div ref={ref} data-own-drop={isDropTarget ? "true" : undefined}>
      {children}
    </div>
  );
}

/** 順番待ちに出す「計画に入れています」の行。repo は、キューの行と同じ枝に置くためのリポジトリの名前 */
type PlacingRow = { key: string; repo: string; start: null; placing: OwnAdd };
export type WaitingRow = QueueEntry | PlacingRow;
export const isEntry = (row: WaitingRow): row is QueueEntry => !("placing" in row);

/** 順番待ちの行に、入れている途中の Issue を落とした位置で足す。位置の行がもう無ければ、そのリポジトリの先頭に置く（nd ランタイムと同じ決まり） */
export function withPlacing(entries: readonly QueueEntry[], placing: readonly OwnAdd[], githubOf: (entry: QueueEntry) => string | null): WaitingRow[] {
  const rows: WaitingRow[] = [...entries];
  for (const add of placing) {
    const isOwnRepo = (row: WaitingRow): row is QueueEntry => isEntry(row) && isSameGithub(githubOf(row), add.github);
    const repo = rows.find(isOwnRepo)?.repo ?? add.github.split("/").pop() ?? add.github;
    const before = add.how.kind === "plan" ? add.how.before : null;
    const named = rows.findIndex((row) => isOwnRepo(row) && row.name === before);
    const at = before === null ? -1 : named >= 0 ? named : rows.findIndex(isOwnRepo);
    rows.splice(at < 0 ? rows.length : at, 0, { key: `placing/${add.key}`, repo, start: null, placing: add });
  }
  return rows;
}

export function PlacingLine({ placing }: { placing: OwnAdd }) {
  const { t } = useI18n();
  const { issue, github, number, tracker } = placing;
  const name = refTextOf(placing);
  return (
    <li className="nd-local-row nd-run-row" data-placing={placing.key}>
      <strong data-part="row-ref">{issue === null ? <IssueRef repo={github} redmine={tracker === "redmine" ? { url: null } : null} number={number} /> : <OwnRef issue={issue} name={name} />}</strong>
      <span className="nd-own-title" title={issue?.title}>
        {issue?.title}
      </span>
      <span className="nd-note nd-own-placing" role="status">
        {t("local.queue.own.adding")}
      </span>
    </li>
  );
}

/** 入れた Issue が、順番待ちでなく「条件を待つ Issue」に入ったことの知らせ */
export function HeldNote({ landed, held, githubOf }: { landed: readonly OwnAdd[]; held: readonly QueueEntry[]; githubOf: (entry: QueueEntry) => string | null }) {
  const { t } = useI18n();
  const moved = landed.filter((add) => held.some((entry) => entry.issue === add.number && isSameGithub(githubOf(entry), add.github)));
  return moved.length === 0 ? null : (
    <p className="nd-note" role="status" data-part="own-held">
      {t("local.queue.own.held", { issues: moved.map(refTextOf).join("・") })}
    </p>
  );
}
