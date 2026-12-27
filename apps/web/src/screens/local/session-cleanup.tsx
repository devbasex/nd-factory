import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { useKeptState } from "../../sw/kept-state.ts";
import { Button } from "../../ui/button.tsx";
import { useNoticeHeight } from "../../ui/notice-height.ts";
import { useWriter } from "../shared/use-writer.ts";
import { isAsked, unitsOf } from "./chunks.ts";
import { stateKindOf, timeOf } from "./group-sessions.ts";
import { startBlock } from "./new-session.ts";
import { type SessionFeed, SessionFeedContext } from "./session-feed.ts";
import { containerKey } from "./session-list.ts";
import { useSessionName } from "./session-nav.tsx";

// 開始のページで元のセッションを選んだ後の、今作った空のセッションの片付け（docs/nd-factory/detail/web-screens.md の「空のセッションの片付け」）。
// 元のセッションの再開に数分かかり、その間にページを移れるので、枠に 1 つだけ置く。未保存の変更は、マシンの nd ランタイムが数えて止める

type ContainerRow = ListRow<"session_containers.list">;
type SessionRow = ListRow<"local_sessions.list">;
type Client = RouteClient<"R17">;
type Place = Pick<ContainerRow, "machine_id" | "session_id">;

// empty は片付けるセッション、target は選んだ元のセッション。sentAt は、削除を指示したときの empty の行の時刻で、指示する前は null
type Job = { empty: Place; target: Place; sentAt: string | null };
/** 残した理由。unchecked は、失う作業が無いと確かめられなかったか、削除が終わらなかった */
type KeptWhy = "asked" | "unsaved" | "unchecked";
type Kept = { place: Place; why: KeptWhy };

export type SessionCleanup = {
  kept: readonly Kept[];
  /** target が動いたら、失う作業の無い empty を削除する */
  discard: (empty: Place, target: Place) => void;
  /** 削除を指示する前なら、取りやめる */
  cancel: (empty: Place) => void;
  dismiss: (place: Place) => void;
};

export const SessionCleanupContext = createContext<SessionCleanup>({ kept: [], discard: () => {}, cancel: () => {}, dismiss: () => {} });

const placeOf = ({ machine_id, session_id }: Place): Place => ({ machine_id, session_id });
const isAt = (place: Place) => (c: Place) => containerKey(c) === containerKey(place);
const unsavedWhy = (container: ContainerRow): KeptWhy => (container.unsaved?.unknown === false ? "unsaved" : "unchecked");

// 1 件の一覧の応答。読めないか、続きのページがあれば null
async function allOf<T>(reply: ReturnType<Client["call"]>): Promise<readonly T[] | null> {
  const got = await reply.catch(() => null);
  if (got?.kind !== "response" || !got.result.ok) return null;
  const first = got.result.results[0] as { ok: boolean; items?: readonly T[]; next_cursor?: string | null } | undefined;
  return first?.ok === true && first.items !== undefined && (first.next_cursor ?? null) === null ? first.items : null;
}

// 会話 1 つに人の発言があるか。空の会話は 1 ページに収まるので、続きのページがあれば確かめられないとする
async function askedIn(client: Client, row: SessionRow): Promise<KeptWhy | null> {
  if ((row.continues ?? null) !== null || ["working", "asking"].includes(stateKindOf(row))) return "asked";
  const ids = { machine_id: row.machine_id, container_id: row.container_id, session_id: row.session_id };
  const inputs = await allOf<ListRow<"local_inputs.list">>(client.call("local_inputs.list", [ids]));
  const messages = await allOf<ListRow<"local_messages.list">>(client.call("local_messages.list", [{ ...ids, direction: "newer" }]));
  if (inputs === null || messages === null) return "unchecked";
  const units = unitsOf(messages);
  // 送った文は、会話ログに載るまで時間がかかる
  if (isAsked(units) || inputs.some((input) => input.state !== "withdrawn")) return "asked";
  // 欠けた範囲と、種類を読めないか人の発言の形の崩れた行には、発言があるかもしれない
  return units.some((unit) => unit.kind === "gap" || (unit.kind === "raw" && (unit.type === null || unit.type === "user"))) ? "unchecked" : null;
}

type Verdict = { kind: "wait" } | { kind: "keep"; why: KeptWhy } | { kind: "delete"; row: ContainerRow };

// 削除してよいかを、今の値を読み直して決める
async function judge(client: Client, feed: SessionFeed, { empty, target }: Job): Promise<Verdict> {
  const containers = await allOf<ContainerRow>(client.call("session_containers.list", [{}]));
  if (containers === null) return { kind: "keep", why: "unchecked" };
  const row = containers.find(isAt(empty));
  if (containers.find(isAt(target))?.state !== "running" || row === undefined || row.state === "deleting") return { kind: "wait" };
  if (row.unsaved !== null) return { kind: "keep", why: unsavedWhy(row) };
  const machine = feed.machines.find((m) => m.machine_id === row.machine_id);
  const talks = feed.rows.flatMap((listed) => [...listed.earlier, listed.row]).filter((talk) => talk.agent_id === null && isAt(empty)({ machine_id: talk.machine_id, session_id: talk.container_id as Place["session_id"] }));
  // マシンとつながっていないか、休ませていれば（会話の収集も止まる）、届いた会話が最後までか分からない
  if (machine === undefined || startBlock(machine, null, "unknown") !== null || talks.length === 0) return { kind: "keep", why: "unchecked" };
  for (const talk of talks) {
    const why = await askedIn(client, talk);
    if (why !== null) return { kind: "keep", why };
  }
  return { kind: "delete", row };
}

/** 片付けの口。枠の一覧を読み直すたびに、待っている片付けを 1 歩ずつ進める */
export function useSessionCleanup(client: Client, io: ScreenIo, feed: SessionFeed): SessionCleanup {
  const [jobs, setJobs] = useKeptState<readonly Job[]>("session-cleanup", []);
  const [kept, setKept] = useKeptState<readonly Kept[]>("session-cleanup-kept", []);
  const writer = useWriter(client, io, { returnTo: "/" });
  const waiting = useRef(jobs);
  waiting.current = jobs;
  const busy = useRef(false);

  const drop = useCallback((empty: Place) => setJobs((before) => before.filter((job) => !isAt(empty)(job.empty))), [setJobs]);
  const dismiss = useCallback((place: Place) => setKept((before) => before.filter((k) => !isAt(place)(k.place))), [setKept]);
  const keep = useCallback(
    ({ empty }: Job, why: KeptWhy) => {
      drop(empty);
      setKept((before) => [...before.filter((k) => !isAt(empty)(k.place)), { place: empty, why }]);
    },
    [drop, setKept],
  );

  useEffect(() => {
    // facts が null の間は、一覧が今の値と言えない
    if (busy.current || feed.kind !== "ready" || feed.facts === null) return;
    // 指示した削除の結果
    for (const job of jobs) {
      if (job.sentAt === null) continue;
      const row = feed.containers.find(isAt(job.empty));
      if (row === undefined) drop(job.empty);
      else if (row.state !== "deleting" && timeOf(row.updated_at) > timeOf(job.sentAt)) keep(job, unsavedWhy(row));
    }
    const next = jobs.find((job) => job.sentAt === null && feed.containers.find(isAt(job.target))?.state === "running");
    if (next === undefined) return;
    const advance = async () => {
      const verdict = await judge(client, feed, next);
      // 読む間に取りやめた
      if (verdict.kind === "wait" || !waiting.current.includes(next)) return;
      if (verdict.kind === "keep") return keep(next, verdict.why);
      const { machine_id, session_id } = next.empty;
      const outcome = await writer.submit("session_containers.delete", {}, { ids: { machine_id, session_id } });
      if (outcome.kind !== "confirmed") return keep(next, "unchecked");
      setJobs((before) => before.map((job) => (isAt(next.empty)(job.empty) ? { ...job, sentAt: verdict.row.updated_at } : job)));
      feed.reload();
    };
    busy.current = true;
    void advance()
      .catch(() => keep(next, "unchecked"))
      .finally(() => {
        busy.current = false;
      });
  }, [client, writer, feed, jobs, setJobs, drop, keep]);

  const discard = useCallback(
    (empty: Place, target: Place) => {
      // 元のセッションは、どの場合も片付けない
      if (isAt(empty)(target)) return;
      dismiss(empty);
      setJobs((before) => [...before.filter((job) => ![empty, target].some((place) => isAt(place)(job.empty))), { empty: placeOf(empty), target: placeOf(target), sentAt: null }]);
    },
    [dismiss, setJobs],
  );
  const cancel = useCallback((empty: Place) => setJobs((before) => before.filter((job) => job.sentAt !== null || !isAt(empty)(job.empty))), [setJobs]);
  return useMemo(() => ({ kept, discard, cancel, dismiss }), [kept, discard, cancel, dismiss]);
}

/** 空のセッションを残したことの知らせ。どのページへ移っていても読めるよう、枠に出す */
export function SessionKeptNotice() {
  const { kept } = useContext(SessionCleanupContext);
  return kept.length === 0 ? null : <KeptNotice />;
}

function KeptNotice() {
  const { t } = useI18n();
  const { kept, dismiss } = useContext(SessionCleanupContext);
  const feed = useContext(SessionFeedContext);
  const nameOf = useSessionName(feed);
  const notice = useNoticeHeight();
  return (
    <div ref={notice} className="nd-banner nd-update" role="status" data-part="session-kept">
      {kept.map(({ place, why }) => {
        const container = feed.containers.find(isAt(place));
        return (
          <span key={containerKey(place)} data-notice={why}>
            {t(`local.start.kept.${why}`, { name: container === undefined ? t("local.start.title") : nameOf(container) })}
            <Button onClick={() => dismiss(place)}>{t("common.close")}</Button>
          </span>
        );
      })}
    </div>
  );
}
