import type { QueueTalk, SessionQueue } from "@nd-factory/contracts/rows/local";
import { createClock } from "@nd-factory/core/clock";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { TimeText } from "../../ui/time-text.tsx";
import { ChangeMarksContext, createMarkGate, sessionNumbers, useIsShown, WHOLE } from "../shared/change-marks.ts";
import { useForegroundPolling } from "../shared/foreground-polling.ts";
import { unitsOf } from "./chunks.ts";
import type { ImageLoader } from "./image-view.tsx";
import { SearchLink } from "../shared/place.tsx";
import { RemainingNote } from "../shared/truncated-note.tsx";
import { runSearchOf, withPanel } from "./side-panel.tsx";
import { UnitView } from "./unit-view.tsx";

// 実行の会話（ndf run と ndf supervisor が工程の中で呼ぶ AI の会話）を、進捗のパネルの中で読むだけの形で開く（#1458。
// docs/nd-factory/detail/session-queues.md の「実行の会話の履歴」）。入力欄・答える欄・止める・再開するのボタンは置かない

type TalkRow = ListRow<"run_talk_messages.list">;
type MessageRow = ListRow<"local_messages.list">;

/** 会話ログを読み直す間隔（ミリ秒）。nd ランタイムが会話ログを読み直す間隔と同じ */
const TALK_POLL_MS = 2_000;
/** 開いていることを nd ランタイムへ伝え続ける間隔。サーバーは、読まれてから 60 秒の間だけ、続きを送るよう頼む（apps/api の run-talks.ts） */
const VIEWED_MS = 30_000;

// 実行の会話には画像を添えて送る道が無いので、画像は読まない
const NO_IMAGES: ImageLoader = { load: () => Promise.reject(new Error("no images")) };

/** 開く値。session（会話の ID）が無い会話は開けない */
const talkIdOf = (talk: QueueTalk): string | null => talk.session;

/** 会話の形の語 */
function FormName({ form }: { form: string }) {
  const { t } = useI18n();
  return <>{form === "resume" || form === "secretary" ? t(`local.queue.talk.form.${form}`) : t("local.queue.talk.form.other", { form })}</>;
}

/** 会話の工程・始めた時刻・終わったか。会話の行と履歴の見出しが同じ形で出す */
function TalkState({ talk }: { talk: QueueTalk }) {
  const { t } = useI18n();
  return (
    <>
      {talk.steps.length === 0 ? null : <span>{t("local.queue.talk.steps", { steps: talk.steps.join("・") })}</span>}
      <span className="nd-note">
        <TimeText iso={talk.started_at} mode="relative" />
      </span>
      <span className="nd-note">{t(talk.ended_at === null ? "local.queue.talk.live" : "local.queue.talk.ended")}</span>
    </>
  );
}

/** 会話 1 つの行。形・工程・始めた時刻・終わったか。押すと履歴を開く */
function TalkLine({ talk, search, back }: { talk: QueueTalk; search: string; back: Readonly<Record<string, string>> }) {
  const { t } = useI18n();
  const id = talkIdOf(talk);
  return (
    <li className="nd-local-row" data-talk={id ?? ""}>
      <p className="nd-local-meta">
        <span>
          <FormName form={talk.form} />
        </span>
        <TalkState talk={talk} />
      </p>
      <RemainingNote remaining={talk.steps_rest} all={t("local.queue.rest.talkSteps")} />
      {talk.fallback === null ? null : <p className="nd-note">{t("local.queue.talk.fallback", { reason: talk.fallback })}</p>}
      {id === null ? null : (
        <SearchLink className="nd-link-block" data-part="talk-open" search={withPanel(search, { ...back, panel: "talk", talk: id })}>
          {t("local.queue.talk.open")}
        </SearchLink>
      )}
    </li>
  );
}

/**
 * 実行の詳細の、その実行の AI の会話の並び。talks が undefined なら（まだ詳しく読んでいない・前の nd ランタイム）何も出さない。
 * null は会話の対応を返さない版の NDF、空は会話を残す形で呼んだ工程が無い。工程の中に会話の無い工程があれば、その旨を添える
 */
export function RunTalkRows({ talks, rest, steps, repo, issue, search }: { talks: readonly QueueTalk[] | null | undefined; rest: number | undefined; steps: readonly string[]; repo: string; issue: number; search: string }) {
  const { t } = useI18n();
  if (talks === undefined) return null;
  const talked = new Set((talks ?? []).flatMap((talk) => talk.steps));
  // 届かなかった会話か工程があれば、会話の無い工程だとは言い切れない
  const isCut = rest !== undefined || (talks ?? []).some((talk) => talk.steps_rest !== undefined);
  const fresh = isCut ? [] : steps.filter((step) => !talked.has(step));
  return (
    <section aria-label={t("local.queue.talk.list")} data-part="run-talks">
      <h4>{t("local.queue.talk.list")}</h4>
      {talks === null ? (
        <p className="nd-note" data-part="talk-reason">{t("local.queue.talk.unsupported")}</p>
      ) : talks.length === 0 ? (
        <p className="nd-note" data-part="talk-reason">{t("local.queue.talk.fresh")}</p>
      ) : (
        <>
          <ul className="nd-local-rows">
            {talks.map((talk, i) => (
              <TalkLine key={`${talk.session ?? ""}-${i}`} talk={talk} search={search} back={{ repo, issue: String(issue) }} />
            ))}
          </ul>
          <RemainingNote remaining={rest} all={t("local.queue.rest.runTalks", { number: issue })} />
          {fresh.length === 0 ? null : <p className="nd-note" data-part="talk-fresh">{t("local.queue.talk.freshSteps", { steps: fresh.join("・") })}</p>}
        </>
      )}
    </section>
  );
}

/** 進捗のパネルの一番下の、計画の判断（ndf supervisor）の会話のカード。閉じて始める。会話が無ければ出さない */
export function JudgeTalksCard({ talks, rest, command, search }: { talks: readonly QueueTalk[] | undefined; rest: number | undefined; command: string; search: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (talks === undefined || talks.length === 0) return null;
  const label = t("local.queue.talk.judgeCard");
  return (
    <section className="nd-queue-card" data-card="judge-talks" data-later="" aria-label={label}>
      <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>
          <span data-part="card-name">
            {label} <span className="nd-note">{talks.length}</span>
          </span>
        </summary>
        <p className="nd-note" data-part="group-note">
          {t("local.queue.talk.judgeNote")}
        </p>
        <ul className="nd-local-rows">
          {talks.map((talk, i) => (
            <TalkLine key={`${talk.session ?? ""}-${i}`} talk={talk} search={search} back={{}} />
          ))}
        </ul>
        <RemainingNote remaining={rest} all={t("local.queue.rest.talks", { command })} />
      </details>
    </section>
  );
}

/** キューの中から、会話の ID が talk の要約を探す。Issue の実行の会話なら、その実行の repo と issue も返す */
function findTalk(queue: SessionQueue | null, talk: string | null): { talk: QueueTalk; run: { repo: string; issue: number } | null } | null {
  if (queue === null || talk === null) return null;
  const judge = queue.talks?.find((one) => one.session === talk);
  if (judge !== undefined) return { talk: judge, run: null };
  for (const run of queue.runs) {
    const found = run.talks?.find((one) => one.session === talk);
    if (found !== undefined) return { talk: found, run: { repo: run.repo, issue: run.issue } };
  }
  return null;
}

/** 会話ログのチャンクを、手元の会話の解釈の部品が受ける形へ写す（本文はそのまま） */
const asMessage = (talk: string, row: TalkRow): MessageRow => ({ seq: row.offset, file_id: `${talk.slice(0, 16)}-0`, offset: row.offset, length: row.length, read_at: row.received_at, gap: false, gap_reason: null, body: row.body });

/** 履歴が無いか途中のときに出す理由。出すものが無ければ null */
function reasonOf(talk: QueueTalk, halted: boolean, hasRows: boolean, nowMs: number): { key: "outside" | "gone" | "goneNoTime" | "offline" | "loading"; at?: string } | null {
  if (talk.outside === true) return { key: "outside" };
  if (!talk.transcript) {
    if (talk.keep_until !== null && Date.parse(talk.keep_until) <= nowMs) return { key: "gone", at: talk.keep_until };
    return { key: "goneNoTime" };
  }
  if (halted) return { key: "offline" };
  return hasRows ? null : { key: "loading" };
}

/**
 * 実行の会話の履歴のパネルの中身。2 秒ごと（変化の印を使う間は、本文が届いたとき）に続きを読む。読むたびに、nd ランタイムにその会話ログの続きを送らせる（サーバーが残す）。
 * place はセッションのコンテナ、halted はセッションが止まっているか（マシンにつながらない）
 */
export function RunTalkBody({ client, place, queue, talk: talkId, search, halted, nowMs }: { client: RouteClient<"R17">; place: { machine_id: string; session_id: string } | null; queue: SessionQueue | null; talk: string | null; search: string; halted: boolean; nowMs: number }) {
  const { t, locale, timeZone } = useI18n();
  const found = findTalk(queue, talkId);
  const [rows, setRows] = useState<readonly TalkRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const marks = useContext(ChangeMarksContext);
  const now = useRef(() => {});
  const isLive = !halted && found?.talk.ended_at === null;
  // 終わっていない会話は、読んだことがサーバーに残る間に、もう一度読む
  const due = useRef<() => readonly string[]>(() => []);
  const askedAt = useRef(0);
  const [clock] = useState(createClock);
  useEffect(() => {
    due.current = () => (place === null || marks.isInterval(place.machine_id, place.session_id) || (isLive && clock.epochMs() - askedAt.current >= VIEWED_MS) ? [WHOLE] : []);
  });
  const [gate] = useState(() => createMarkGate(marks, clock, () => due.current()));
  const isShown = useIsShown();
  const machineId = place?.machine_id;
  const sessionId = place?.session_id;
  useEffect(() => {
    if (machineId === undefined || sessionId === undefined || talkId === null) return;
    gate.ask(null);
    const wake = () => {
      gate.ask(null);
      now.current();
    };
    return marks.follow({ machineId, containerId: sessionId, isConversation: true, isShown, numbersOf: (mark) => sessionNumbers(mark, sessionId, ["talk"]), rules: { talk: { recheck: false } }, wake });
  }, [marks, gate, isShown, machineId, sessionId, talkId]);
  const read = gate.wrap(async (_names, _resumed, signal) => {
    if (place === null || talkId === null) return;
    askedAt.current = clock.epochMs();
    const reply = await client.call("run_talk_messages.list", [{ machine_id: place.machine_id as never, session_id: place.session_id as never, talk: talkId, ...(cursor === null ? {} : { cursor }) }]);
    signal.throwIfAborted();
    if (reply.kind !== "response" || !reply.result.ok) throw new Error("read");
    const first = reply.result.results[0];
    if (first === undefined || !first.ok) throw new Error("read");
    const items = first.items as readonly TalkRow[];
    const last = items.at(-1);
    if (last === undefined) return;
    // 1 ページで終わらなければ、続きを次の回に読む
    if (first.next_cursor !== null) gate.ask(null);
    setRows((prev) => [...prev, ...items.filter((item) => !prev.some((p) => p.offset === item.offset))]);
    setCursor(first.next_cursor ?? String(last.offset + last.length));
  });
  useForegroundPolling(read, TALK_POLL_MS, false, now);
  const units = useMemo(() => (talkId === null ? [] : unitsOf(rows.map((row) => asMessage(talkId, row)))), [rows, talkId]);
  const run = runSearchOf(search);
  // どの実行の会話かが URL にあれば、開いた詳細へ戻る
  const back = run !== "" ? run : found?.run == null ? withPanel(search, { panel: "queue" }) : withPanel(search, { panel: "run", repo: found.run.repo, issue: String(found.run.issue) });
  const backLink = (
    <p>
      <SearchLink search={back}>{t("local.queue.talk.back")}</SearchLink>
    </p>
  );
  if (found === null) {
    return (
      <div data-part="run-talk">
        {backLink}
        <p className="nd-note">{t("local.queue.talk.notFound")}</p>
      </div>
    );
  }
  const { talk } = found;
  const reason = reasonOf(talk, halted, rows.length > 0, nowMs);
  return (
    <div data-part="run-talk">
      {backLink}
      <h3>
        <FormName form={talk.form} />
      </h3>
      <p className="nd-local-meta">
        <TalkState talk={talk} />
      </p>
      <p className="nd-note" data-part="talk-readonly">
        {t("local.queue.talk.readOnly")}
      </p>
      {reason === null ? null : (
        <p className="nd-note" role="status" data-part="talk-reason" data-reason={reason.key}>
          {reason.at === undefined ? t(`local.queue.talk.${reason.key}`) : t("local.queue.talk.gone", { at: formatDateTime(reason.at, { locale, timeZone }) })}
        </p>
      )}
      {units.length === 0 ? null : (
        <ol className="nd-chat-flow" aria-label={t("local.queue.talk.flow")} data-part="talk-flow">
          {units.map((unit, i) => (
            <li key={i}>
              <UnitView unit={unit} images={NO_IMAGES} />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
