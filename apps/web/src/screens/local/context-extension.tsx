import { type ReactNode, useContext, useEffect, useState } from "react";
import { Link } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { messageId, type SystemMessage, SystemMessagesContext } from "../../ui/system-messages.ts";
import { startForegroundPolling } from "../shared/foreground-polling.ts";
import { useTicker } from "../shared/poll.ts";
import { announceWritten } from "../shared/stale-reads.ts";
import { classifyDirect } from "../shared/write-send.ts";
import type { SessionFeed } from "./session-feed.ts";
import { containerPath, useSessionName } from "./session-nav.tsx";

// 会話の量の上限の延長の問いと結果を、システムメッセージとして出す（docs/nd-factory/context-extension.md の「フロントの動き」）。
// 期限は NDF が決めた until だけを使い、ここで数え始めない。延ばせたかは、一覧の行の result で決まる

type ContainerRow = ListRow<"session_containers.list">;
type Wait = NonNullable<ContainerRow["context_extension"]>;
type Answer = NonNullable<Wait["answer"]>;
type Result = NonNullable<Wait["result"]>;
type Place = Pick<ContainerRow, "machine_id" | "session_id">;

/** 答えた後に、結果を読み直す間隔 */
const RESULT_POLL_MS = 2_000;
// 端末の時計が大きくずれていても、setTimeout に渡せる長さに収める
const LONGEST_TIMER_MS = 60_000;

const ASK_SCOPE = "context-extension";
const RESULT_SCOPE = "context-extension-result";

const SENDING: Readonly<Record<Answer, MessageKey>> = { extend: "systemMessages.extension.extending", decline: "systemMessages.extension.declining" };
const RESULTS: Readonly<Record<Result, MessageKey>> = { extended: "systemMessages.extension.extended", declined: "systemMessages.extension.declined", late: "systemMessages.extension.late" };
// 期限の後に届いた答えを断った理由。state_mismatch は、答えの無い待ちが終わって行から消えた後
const LATE_REASONS: ReadonlySet<string> = new Set(["extension_expired", "state_mismatch"]);

// この端末で押した答え。sending は送っている途中、accepted は API が受けて結果を待つ間、failed は送れなかった、
// done は結果を出し終えたか、ほかの端末の答えが通ったか、待ちが無くなった
type Pressed = { place: Place; title: string; answer: Answer; phase: "sending" | "accepted" | "failed" | "done" };
type PressedMap = ReadonlyMap<string, Pressed>;

const isBefore = (until: string, now: number): boolean => now < Date.parse(until);

/** 切り替えずに会話を続けられる待ちか。答えを待つ間と、延長すると答えた後が当たる */
export const isExtending = ({ context_extension: wait }: Pick<ContainerRow, "context_extension">, now: number): boolean =>
  wait !== undefined && (wait.answer === null ? isBefore(wait.until, now) : wait.answer === "extend" && wait.result !== "late");

const askId = ({ session_id }: Pick<Place, "session_id">): Pick<SystemMessage, "scope" | "kind"> => ({ scope: ASK_SCOPE, kind: `extension:${session_id}` });

type Props = { feed: SessionFeed; client: RouteClient<"R2">; io: ScreenIo };

/** 描くものは無い。ログインの間に 1 つだけ置き、ページを移っても、押した答えの結果を出す */
export function ContextExtensionMessages({ feed, client, io }: Props) {
  const { t, now } = useI18n();
  const store = useContext(SystemMessagesContext);
  const isOn = useContext(FeatureFlagsContext).get("context_extension") === true;
  const nameOf = useSessionName(feed);
  // 最後に読めた今の値。端末の写しでは出さず、読み直せない間も期限で消せるように持つ
  const [seen, setSeen] = useState<readonly ContainerRow[] | null>(null);
  if (feed.facts !== null && seen !== feed.containers) setSeen(feed.containers);
  const [pressed, setPressed] = useState<PressedMap>(new Map());
  const [tick, setTick] = useState(0);

  const mark = (waitId: string, entry: Pressed) => setPressed((before) => new Map(before).set(waitId, entry));
  // 結果は起きたときに 1 回だけ渡す。渡し続けると、閉じた印をほかのタブが消したときに出し直す
  const settle = (waitId: string, entry: Pressed, result: Result) => {
    mark(waitId, { ...entry, phase: "done" });
    store.close(messageId(askId(entry.place)));
    const message: SystemMessage = { scope: RESULT_SCOPE, kind: `extension-result:${entry.place.session_id}`, mark: `${result}:${waitId}`, style: "notice", first: true, title: entry.title, text: t(RESULTS[result]), record: { lines: [{ key: RESULTS[result] }], targets: [entry.place] } };
    store.sync([RESULT_SCOPE], [...store.snapshot().filter((one) => one.scope === RESULT_SCOPE && one.kind !== message.kind), message]);
  };

  const press = async (container: ContainerRow, wait: Wait, answer: Answer) => {
    const { machine_id, session_id } = container;
    const entry: Pressed = { place: { machine_id, session_id }, title: nameOf(container), answer, phase: "sending" };
    mark(wait.wait_id, entry);
    const reply = await client.call("session_context_extensions.answer", [{ machine_id, session_id, wait_id: wait.wait_id, answer }]).catch(() => null);
    const verdict = reply === null || reply.kind === "aborted" ? null : classifyDirect(reply, false);
    const refused = verdict?.kind === "rejected" ? verdict.reason : null;
    if (verdict?.kind === "confirmed") mark(wait.wait_id, { ...entry, phase: "accepted" });
    else if (refused !== null && LATE_REASONS.has(refused)) settle(wait.wait_id, entry, "late");
    // ほかの端末が先に違う答えをした。結果は、押した答えの通った端末に出る
    else if (refused === "extension_answered") mark(wait.wait_id, { ...entry, phase: "done" });
    else mark(wait.wait_id, { ...entry, phase: "failed" });
    announceWritten("session_context_extensions.answer");
  };

  // 送れなかったものも読む。応答だけが届かず、答えは受けられていることがある
  useEffect(() => {
    const open = [...pressed].filter(([, { phase }]) => phase === "accepted" || phase === "failed");
    if (open.length === 0) return;
    let isLive = true;
    const read = async (_resumed: boolean, signal: AbortSignal) => {
      if (!io.online()) return;
      const rows = await readContainers(client, open.map(([, { place }]) => place.machine_id));
      if (!isLive || signal.aborted || rows === null) return;
      for (const [waitId, entry] of open) {
        const wait = rows.find(({ machine_id, session_id }) => machine_id === entry.place.machine_id && session_id === entry.place.session_id)?.context_extension;
        if (wait?.wait_id === waitId && wait.answer === null) continue;
        if (wait?.wait_id !== waitId || wait.answer !== entry.answer) mark(waitId, { ...entry, phase: "done" });
        else if (wait.result !== null) settle(waitId, entry, wait.result);
        else if (entry.phase === "failed") mark(waitId, { ...entry, phase: "accepted" });
      }
    };
    const stop = startForegroundPolling(read, RESULT_POLL_MS);
    return () => {
      isLive = false;
      stop();
    };
    // settle は描くたびに作るが、読むのは押した答えが変わったときだけ始め直す
  }, [pressed, client, io]);

  const asks = (isOn ? (seen ?? []) : []).flatMap((container) => {
    const wait = container.context_extension;
    if (wait === undefined) return [];
    const phase = pressed.get(wait.wait_id)?.phase;
    const isShown = phase === "sending" || phase === "accepted" || (phase !== "done" && wait.answer === null && isBefore(wait.until, now()));
    return isShown ? [{ container, wait, phase }] : [];
  });
  const deadline = Math.min(...asks.filter(({ phase }) => phase === undefined || phase === "failed").map(({ wait }) => Date.parse(wait.until)));
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.min(deadline - now(), LONGEST_TIMER_MS));
    return () => clearTimeout(timer);
  }, [deadline, now, tick]);

  useEffect(() => {
    if (seen === null) return;
    const messages = asks.map(({ container, wait, phase }): SystemMessage => {
      const answer = pressed.get(wait.wait_id)?.answer;
      return {
        ...askId(container),
        mark: wait.wait_id,
        style: "action",
        first: true,
        title: nameOf(container),
        text: t("systemMessages.extension.ask"),
        record: { lines: [{ key: "systemMessages.extension.ask" }], targets: [{ machine_id: container.machine_id, session_id: container.session_id }] },
        detail: (
          <ExtensionAsk
            until={wait.until}
            io={io}
            sending={answer !== undefined && phase !== "failed" ? SENDING[answer] : null}
            hasFailed={phase === "failed"}
            onAnswer={(next) => void press(container, wait, next)}
            link={<Link to={containerPath(feed, container)}>{t("systemMessages.extension.open")}</Link>}
          />
        ),
      };
    });
    store.sync([ASK_SCOPE], messages);
  });
  return null;
}

async function readContainers(client: RouteClient<"R2">, machineIds: readonly ContainerRow["machine_id"][]): Promise<readonly ContainerRow[] | null> {
  const [first, ...rest] = [...new Set(machineIds)].map((machine_id) => ({ machine_id }));
  if (first === undefined) return [];
  const reply = await client.call("session_containers.list", [first, ...rest]);
  if (reply.kind !== "response" || !reply.result.ok) return null;
  const rows: ContainerRow[] = [];
  for (const result of reply.result.results) {
    if (!result.ok) return null;
    rows.push(...result.items);
  }
  return rows;
}

type AskProps = { until: string; io: ScreenIo; sending: MessageKey | null; hasFailed: boolean; onAnswer: (answer: Answer) => void; link: ReactNode };

/** 残り時間と 2 つのボタン。残り時間は減っていくので、読み上げる文（トーストの題と文）の外に置く */
function ExtensionAsk({ until, io, sending, hasFailed, onAnswer, link }: AskProps) {
  const { t, now } = useI18n();
  useTicker(1_000);
  const left = Math.max(0, Math.ceil((Date.parse(until) - now()) / 1_000));
  const isBusy = sending !== null;
  const isOffline = !io.online();
  return (
    <>
      <p className="nd-note" role="timer" data-part="extension-left">
        {t("systemMessages.extension.left", { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` })}
      </p>
      {hasFailed ? <p role="alert">{t("systemMessages.extension.failed")}</p> : null}
      {sending === null ? null : <p role="status">{t(sending)}</p>}
      <div className="nd-toast-actions">
        <Button variant="primary" needsConnection={isOffline} disabled={isBusy} onClick={() => onAnswer("extend")}>
          {t("systemMessages.extension.extend")}
        </Button>
        <Button disabled={isBusy || isOffline} onClick={() => onAnswer("decline")}>
          {t("systemMessages.extension.decline")}
        </Button>
      </div>
      {link}
    </>
  );
}
