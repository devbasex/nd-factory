import type { Clock } from "@nd-factory/core/clock";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { formatDuration, formatRelative } from "../../i18n/format.ts";
import { type Activity, activityOf, type ActivitySource, shortTokens } from "./session-activity.ts";

// 会話の末尾の、動いていることを示す 1 行の描き方（docs/nd-factory/detail/local-conversation.md の「動いていることの表示」）

const TICK_MS = 1000;

/** 動いている印。読み上げの言葉は置く側が添える */
export const MovingMark = () => (
  <span className="nd-moving" aria-hidden="true">
    ✳
  </span>
);

/** 1 秒ごとに進む今の時刻。通信はしない */
function useNow(clock: Clock): number {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") setTick((n) => n + 1);
    }, TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return clock.epochMs();
}

/** 読み上げの言葉の組。ツールと思考の行き来と、秒の進みは知らせない */
const SAY = { thinking: "working", tool: "working", background: "background", asking: "asking", disconnected: "disconnected" } as const;

export type SessionActivityProps = {
  source: ActivitySource;
  clock: Clock;
  // 進捗のパネルを開く URL の後ろの値
  queueSearch: string;
  onOpenQueue: () => void;
};

/** 人の答えを待っていることは、上の進捗の帯が出す。ここには、待つ間も裏で動いているものだけを出す */
export function SessionActivity({ source, clock, queueSearch, onOpenQueue }: SessionActivityProps) {
  const now = useNow(clock);
  const found = activityOf(source, now);
  const activity = found?.kind === "asking" ? found.background : found;
  return activity === null ? null : (
    <div className="nd-activity" data-activity={activity.kind}>
      <Line activity={activity} now={now} queueSearch={queueSearch} onOpenQueue={onOpenQueue} />
    </div>
  );
}

/** 上の 1 行の読み上げ。ほかの行が代わりに出ている間も、状態の変わりを知らせる */
export function SessionActivitySpoken({ source, clock }: Pick<SessionActivityProps, "source" | "clock">) {
  const { t } = useI18n();
  const activity = activityOf(source, useNow(clock));
  return <Announce say={activity === null ? null : SAY[activity.kind]} text={(say) => t(say === "asking" ? "local.activity.asking" : `local.activity.say.${say}`)} />;
}

type Say = (typeof SAY)[keyof typeof SAY];

/** スクリーンリーダーへの知らせ。状態が変わったときだけ文が変わる。終わったことは、動いていた後にだけ知らせる */
function Announce({ say, text }: { say: Say | null; text: (say: Say | "done") => string }) {
  const last = useRef<Say | null>(null);
  useEffect(() => {
    if (say !== null) last.current = say;
  }, [say]);
  const moved = last.current === "working" || last.current === "background";
  return (
    <p className="nd-visually-hidden" role="status" data-part="activity-status">
      {say !== null ? text(say) : moved ? text("done") : ""}
    </p>
  );
}

function Line({ activity, now, queueSearch, onOpenQueue }: { activity: Exclude<Activity, { kind: "asking" }>; now: number } & Pick<SessionActivityProps, "queueSearch" | "onOpenQueue">) {
  const { t, locale, timeZone } = useI18n();
  if (activity.kind === "disconnected") {
    // 端末の時計が遅れていても「〜後」と出さない
    const at = formatRelative(new Date(Math.min(activity.at, now - 1)).toISOString(), now, { locale, timeZone });
    return <p>{t("local.activity.disconnected", { at })}</p>;
  }
  const elapsed = activity.since === null ? null : formatDuration(now - activity.since, { locale });
  const count = activity.kind === "background" ? activity.count : activity.background;
  const works = count === 0 ? null : t(activity.kind === "background" ? "local.activity.works" : "local.activity.alsoWorks", { count });
  // 狭い幅でも 1 行に収まるよう、裏の作業と 1 行にまとめるときは token の数を出さない
  const tokens = activity.kind === "thinking" && works === null ? activity.tokens : null;
  const time = elapsed === null || tokens === null ? elapsed : t("local.activity.timeTokens", { time: elapsed, tokens: shortTokens(tokens) });
  const facts = (activity.kind === "background" ? [works, time] : [time, works]).filter((fact) => fact !== null);
  const body = (
    <>
      <MovingMark />
      <span data-part="activity-doing">
        <Doing activity={activity} />
      </span>
      {facts.length === 0 ? null : <span data-part="activity-time">{t("local.activity.facts", { facts: facts.join(t("local.activity.separator")) })}</span>}
    </>
  );
  return works !== null ? (
    <Link to={{ search: queueSearch }} onClick={onOpenQueue}>
      {body}
    </Link>
  ) : (
    <p>{body}</p>
  );
}

function Doing({ activity }: { activity: Exclude<Activity, { kind: "asking" | "disconnected" }> }) {
  const { t } = useI18n();
  if (activity.kind === "thinking") return t("local.activity.thinking");
  if (activity.kind === "tool") return t("local.activity.tool", { name: activity.name });
  return t("local.activity.say.background");
}
