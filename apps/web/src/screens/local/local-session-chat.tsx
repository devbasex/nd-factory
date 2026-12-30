import type { AgentSender } from "@nd-factory/contracts/hook-notice";
import { lazy, memo, type ReactNode, Suspense } from "react";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import type { DisplayUnit } from "../../transcript/types.ts";
import { Button } from "../../ui/button.tsx";
import { RefRepoContext } from "../../ui/github-ref.tsx";
import { Loading } from "../../ui/loading.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { ConversationFlow, type ConversationFlowProps } from "../conversation.tsx";
import { openDocks } from "../frame/dock-places.ts";
import { DevContainerInputNote } from "../shared/dev-container-input.tsx";
import { keepFieldFocus, passFieldFocus } from "./composer-press.ts";
import { GithubRequests } from "./github-requests.tsx";
import type { ImageLoader } from "./image-view.tsx";
import { TalkActionDialog } from "./local-session-action.tsx";
import { TalkDock } from "./local-session-dock.tsx";
import type { TalkState } from "./local-session-state.ts";
import type { Talk } from "./local-session-talk.ts";
import { QuestionAnswersContext } from "./question-answer.tsx";
import { RequirementsAnswersContext } from "./requirements-card.tsx";
import { LearnContext, LearnStages } from "./learn-talk.ts";
import { SafetyChoicesContext } from "./safety-card.tsx";
import type { FlowItem, SentMark, SentPlacement, SentRow } from "./sent-rows.ts";
import { SentState } from "./sent-state.tsx";
import { SessionRepoContext } from "./session-links.ts";
import { SessionMessages } from "./session-messages.tsx";
import { SessionStartPanel } from "./session-start.tsx";
import { SettingPlans } from "./setting-plans.tsx";
import { Disclosure, type SubagentSource } from "./tool-view.tsx";
import { TranscriptDetailContext } from "./transcript-detail.ts";
import { ReadImagesContext, type SourceLoader, UnitView } from "./unit-view.tsx";

// 会話の流れ。発言・送った文の行・末尾のカードと、下端の入力欄

// 手元の Chrome への接続のカード。フィーチャートグル local_browser が On の人だけが読み込む
const BrowserCard = lazy(async () => ({ default: (await import("./browser-connection.tsx")).BrowserCard }));

type Item = ConversationFlowProps["items"][number];

/** 送った文の行の送り手。出所のある文は nd-factory の仕組み（エージェント）が組んだ文で、人の印を付けない。押した人の呼び名は会話に載るまで分からない */
const senderOf = ({ origin, fromSession }: SentRow): { fromScreen: true } | { agent: AgentSender } =>
  origin === undefined ? { fromScreen: true } : { agent: { origin, by: null, ...(fromSession === undefined ? {} : { session: fromSession }) } };

function unitLabelKey(unit: DisplayUnit): "human" | "agent" | "session" | "assistant" | "tool" | "system" | "other" {
  switch (unit.kind) {
    case "human":
      // nd-factory の仕組みが組んだ文と、別のセッションから届いた文は、人の発言と呼ばない
      if (unit.agent === undefined) return "human";
      return unit.agent.origin === "session_message" ? "session" : "agent";
    case "command":
      return "human";
    case "assistant":
      return "assistant";
    case "tool_group":
    case "tool_result":
      return "tool";
    case "system":
    case "task_notice":
    case "secrets_notice":
    case "gap":
    case "file_switch":
    case "relay_switch":
    case "relay_prompt":
      return "system";
    default:
      return "other";
  }
}

// 指紋に入れない項目。読み直すと変わる番号と、後から足される続き・結果
const CHANGING: ReadonlySet<string> = new Set(["key", "lastAt", "outputTokens", "source", "line", "count", "types", "units", "result", "resultAgentId", "output", "summary", "images"]);
const MARK_CHARS = 500;
/** 読み直しても変わらない、単位の指紋。変わる項目を除いた先頭の文から作る。テストが確かめるために書き出す @internal */
export function markOf(unit: DisplayUnit): string {
  const text = JSON.stringify(unit, (name, value: unknown) => (CHANGING.has(name) ? undefined : value)).slice(0, MARK_CHARS);
  // 32 ビットの FNV-1a。端末に残るのは数だけで、文は読み戻せない
  return [...text].reduce((hash, char) => Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0, 0x811c9dc5).toString(36);
}

// 末尾の単位が増えた・伸びたときに変わる値（末尾へ送る契機）
function followKeyOf(units: readonly DisplayUnit[]): string | null {
  const last = units.at(-1);
  if (last === undefined) return null;
  const blocks = last.kind === "assistant" ? last.blocks : last.kind === "tool_group" ? last.units.flatMap((unit) => unit.blocks) : [];
  const size = blocks.length + blocks.filter((b) => b.type === "tool_use" && b.result !== null).length;
  return `${units.length}:${last.key}:${size}`;
}

type UnitRowProps = { unit: DisplayUnit; images: ImageLoader; sources: SourceLoader | null; subagents: SubagentSource; sent: SentMark | null };

const sameMark = (a: SentMark | null, b: SentMark | null): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

// 会話の 1 単位の行。届くたびや読み直すたびに一覧を作り直しても、中身の変わらない単位は描き直さない。
// 数百の単位を毎回描き直すと、スクロールの間にフレームが落ちる（#1144）。
// 読み上げの名前（日時の書式）もここで作る。ページを描くたびに全部の単位で作ると、読み出しのたびに数百の書式を作り直し、遅い機械でフレームを落とす
const UnitRow = memo(
  function UnitRow({ unit, images, sources, subagents, sent }: UnitRowProps) {
    const { t, locale, timeZone } = useI18n();
    const label = t("local.session.unitAria", {
      kind: t(`local.session.unit.${unitLabelKey(unit)}`),
      at: "at" in unit && unit.at !== null ? formatDateTime(unit.at, { locale, timeZone }) : "",
    });
    return (
      <li>
        <article aria-label={label}>
          <UnitView unit={unit} images={images} {...(sources === null ? {} : { sources })} subagents={subagents} />
          {sent === null ? null : <SentState mark={sent} />}
        </article>
      </li>
    );
  },
  (a, b) => a.unit === b.unit && a.images === b.images && a.sources === b.sources && a.subagents === b.subagents && sameMark(a.sent, b.sent),
);

/** 送った文の行を、会話の単位と同じ形にする。シークレットを渡した知らせは 1 行だけにする */
const unitOfRow = (row: SentRow): DisplayUnit =>
  row.notice === undefined
    ? { kind: "human", key: row.key, at: row.at, text: row.text, images: [], ...senderOf(row), attached: row.images, source: { lines: [] } }
    : { kind: "secrets_notice", key: row.key, at: row.at, text: row.text, ...row.notice, source: { lines: [] } };

/** 流れの 1 件の、鍵・指紋と、描く単位と状態。会話ログにある単位だけが、元の行を開ける（isLogged） */
function entryOf(item: Exclude<FlowItem, { notices: unknown }>, byUnit: SentPlacement["byUnit"]): Pick<Item, "key" | "mark"> & { unit: DisplayUnit; sent: SentMark | null; isLogged: boolean } {
  if ("row" in item) {
    const { row } = item;
    // シークレットを渡した知らせには、送った状態を添えない
    return { key: row.key, mark: () => row.key, unit: unitOfRow(row), sent: row.notice === undefined ? row.mark : null, isLogged: false };
  }
  const { unit } = item;
  const sent = byUnit.get(unit.key);
  // 会話ログの文が書き換わっていても、打ったとおりの文を出す（#1418）
  const typed = sent?.text === undefined || unit.kind !== "human" ? unit : { ...unit, text: sent.text };
  return { key: sent?.key ?? unit.key, mark: () => markOf(unit), unit: typed, sent: unit.kind === "secrets_notice" ? null : (sent?.mark ?? null), isLogged: true };
}

/** 渡せなかった、返事の要らない知らせ。1 行にまとめ、開くと 1 つずつの状態と全文を出す */
function FailedNotices({ rows }: { rows: readonly SentRow[] }) {
  const { t } = useI18n();
  const label = t("local.message.noReplyNotices", { count: rows.length });
  // 届いたか分からないものが混ざれば、行の状態もそちらにする。届いていないと言い切らない
  const { badge } = (rows.find((row) => row.mark.badge.labelKey === "local.message.unconfirmedShort") ?? rows[0]!).mark;
  return (
    <li>
      <article aria-label={label} data-part="failed-notices">
        <div className="nd-task-notice">
          <Disclosure label={label} badge={<StatusBadge {...badge} />}>
            {rows.map((row) => (
              <div key={row.key}>
                <p className="nd-plain">{row.text}</p>
                <SentState mark={row.mark} />
              </div>
            ))}
          </Disclosure>
        </div>
      </article>
    </li>
  );
}

function flowItemsOf({ flow, read: { transcript }, subagents }: Talk): Item[] {
  return flow.items.map((item) => {
    if ("notices" in item) {
      const { key } = item.notices[0];
      return { key, mark: () => key, uncounted: true, node: <FailedNotices rows={item.notices} /> };
    }
    const { key, mark, unit, sent, isLogged } = entryOf(item, flow.placed.byUnit);
    return { key, mark, uncounted: !isLogged, node: <UnitRow unit={unit} images={transcript.images} sources={isLogged ? transcript.sources : null} subagents={subagents} sent={sent} /> };
  });
}

/** 前の会話が期限で消えていることを、流れの先頭に出すか。元の PC の会話とのつながりを読んでいる間は出さない */
const showsExpired = ({ place, writing, read }: Talk): boolean =>
  !writing.hasOlder && place.expired && !(place.unjoined && place.feed.past !== "ready") && read.transcript.units.length > 0;

/** 末尾の単位が増えるか、送った文かカードが変わったときに変わる値（末尾へ送る契機） */
function followKeyWith({ flow, cards, writing }: Talk): string | null {
  const units = followKeyOf(writing.shown);
  const tail = [flow.placed.tail.map((row) => row.key).join(" "), cards.planKey, cards.browserKey];
  return tail.every((key) => key === "") ? units : [units ?? "", ...tail].join(" ");
}

type ChatProps = { talk: Talk; state: TalkState };

/** 会話の末尾に添える知らせ */
function TailNotes({ talk, state: { session, behind } }: ChatProps) {
  const { t } = useI18n();
  const { read, refused, stopped } = talk;
  return (
    <>
      {read.olderFailed ? <p className="nd-note" role="status">{t("local.session.olderFailed")}</p> : null}
      {behind ? (
        <p className="nd-chat-newer">
          <Button onClick={() => void read.loadNewer()}>{t("local.session.newer")}</Button>
        </p>
      ) : null}
      {refused && !stopped && (session.open_questions ?? []).length > 0 ? (
        <p className="nd-note" data-part="answer-place">
          {t("local.answer.onTerminal")}
        </p>
      ) : null}
      {/* コマンドの案内は背が高いので、下端に固定せずに会話の末尾へ置く。固定すると、狭い画面で会話を隠す */}
      {refused && read.machine !== null && session.role !== "conductor" ? <DevContainerInputNote machine={read.machine} /> : null}
    </>
  );
}

/** 会話の末尾に並べる、セッションのカード */
function TailCards({ talk, onDeleted }: { talk: Talk; onDeleted: (() => void) | undefined }) {
  const { client, io, frame, place, container, cards, writing, returnTo } = talk;
  if (container === null) return null;
  const source = { client, io, machineId: place.opened.machine_id, sessionId: place.opened.container_id };
  const isMission = container.consultation?.mission === true;
  return (
    <>
      {isMission ? <SettingPlans {...source} frame={frame} ready={frame.deviceOpening !== true} kept={writing.kept} onShown={cards.setPlanKey} onDeleted={onDeleted} /> : null}
      {/* 書き込み先の許可と公開へ出す文のカード。ミッションのセッションだけにある（#1597） */}
      {isMission ? <GithubRequests {...source} returnTo={returnTo} /> : null}
      {/* 別のセッションへ送った指示。開発のセッションからも、ミッションのセッションへ送れる（#2426） */}
      <SessionMessages {...source} returnTo={returnTo} />
      {talk.browserOn ? (
        <Suspense fallback={null}>
          <BrowserCard {...source} returnTo={returnTo} onShown={cards.setBrowserKey} onElsewhere={cards.setBrowserElsewhere} />
        </Suspense>
      ) : null}
    </>
  );
}

/** 会話の中のカードと発言が読む値 */
function TalkContexts({ talk: { writing, repos }, children }: { talk: Talk; children: ReactNode }) {
  return (
    <TranscriptDetailContext value={writing.detail}>
      <QuestionAnswersContext value={writing.answers}>
        <SafetyChoicesContext value={writing.safetyChoices}>
          <RequirementsAnswersContext value={writing.requirementsAnswers}>
            <RefRepoContext value={repos.refs}>
              <SessionRepoContext value={repos.repo}>
                <ReadImagesContext value={writing.readImages}>
                  <LearnContext value={writing.learn}>{children}</LearnContext>
                </ReadImagesContext>
              </SessionRepoContext>
            </RefRepoContext>
          </RequirementsAnswersContext>
        </SafetyChoicesContext>
      </QuestionAnswersContext>
    </TranscriptDetailContext>
  );
}

/** 会話の流れと、下端の入力欄 */
export function TalkChat({ talk, state, onDeleted }: ChatProps & { onDeleted: (() => void) | undefined }) {
  const { t } = useI18n();
  const { client, io, place, read, writing, panels } = talk;
  const { failed, units } = read.transcript;
  const { opened, dock } = place;
  const items = flowItemsOf(talk);
  const expiredNote: Item = { key: "older-expired", mark: () => "older-expired", uncounted: true, node: <li className="nd-note">{t("local.session.olderExpired")}</li> };
  return (
    <section className="nd-chat" aria-label={t("local.session.flow")} onMouseDown={keepFieldFocus} onClickCapture={passFieldFocus}>
      {failed ? <Loading /> : null}
      {units.length === 0 && !failed ? <p className="nd-note">{t("local.session.empty")}</p> : null}
      {/* 人がまだ何も頼んでいない会話には、開始のページを出す */}
      {state.fresh ? <SessionStartPanel client={client} io={io} machineId={opened.machine_id} containerId={opened.container_id} onFill={writing.onFill} /> : null}
      {/* 理解の記録は、学ぶ問いのカードがあるときだけ読む */}
      {writing.learn !== null && writing.learn.cards.size > 0 ? <LearnStages learn={writing.learn} onRead={writing.setExplained} /> : null}
      <TalkContexts talk={talk}>
        <ConversationFlow
          label={t("local.session.flow")}
          olderLabel={t("local.session.older")}
          dataState="messages"
          followKey={followKeyWith(talk)}
          onLoadOlder={writing.loadsOlder ? (ahead) => void read.loadOlder(ahead) : null}
          unseenLabel={(count) => t("local.session.unseen", { count })}
          toEndLabel={t("local.session.toEnd")}
          atEndRef={read.atEnd}
          behind={state.behind ? { label: t("local.session.latest"), onLatest: () => void read.backToLatest() } : null}
          layoutKey={dock === null ? panels.panel : openDocks(dock.places).map(({ id }) => id).join(" ")}
          items={showsExpired(talk) ? [expiredNote, ...items] : items}
          dock={<TalkDock talk={talk} state={state} />}
        >
          <TailNotes talk={talk} state={state} />
          <TailCards talk={talk} onDeleted={onDeleted} />
        </ConversationFlow>
      </TalkContexts>
      <TalkActionDialog action={writing.action} />
    </section>
  );
}
