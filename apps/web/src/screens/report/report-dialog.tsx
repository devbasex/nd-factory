import { INPUT_ANSWER_MAX, shortSessionId } from "@nd-factory/contracts/rows/local";
import { type ReactNode, useEffect, useId, useState } from "react";
import type { FrontState } from "../../app/front-state.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatShortDateTime } from "../../i18n/format.ts";
import { Button } from "../../ui/button.tsx";
import { FormDialog } from "../../ui/form-dialog.tsx";
import type { KeptDrafts } from "../local/kept-draft.ts";
import type { SessionFeed } from "../local/session-feed.ts";
import { nameOf } from "../local/session-nav.tsx";
import { REPORT_ITEMS, type ReportItem, reportMessage, type ReportParts } from "./report-message.ts";
import { firstTarget, pagePlaceOf, type ReportTarget, reportTargets } from "./report-sessions.ts";

// 「問題を伝える」のダイアログ（docs/nd-factory/problem-report.md の「操作の流れ」）。添えるものを見て外し、伝えるセッションを選ぶ

/** 入口を押した時点の、ページの ID とフロントの状態。ID は送らない */
export type ReportSnapshot = { params: Readonly<Record<string, string | undefined>>; state: FrontState };

/** 書きかけの置き場での、欄の名前 */
export const REPORT_DRAFT = "text";

type Props = {
  snapshot: ReportSnapshot;
  feed: SessionFeed;
  online: boolean;
  busy: boolean;
  kept: KeptDrafts;
  /** 前に伝えたセッションの鍵 */
  told: string | null;
  /** 送った結果の文 */
  notes: ReactNode;
  onSend: (target: ReportTarget, message: string) => void;
  onStart: () => void;
  onClose: () => void;
};

/** セッションの呼び名。短いセッション ID があれば、前に付ける */
export function useTargetName(): (target: ReportTarget) => string {
  const { locale, timeZone } = useI18n();
  return ({ session }) => {
    const name = nameOf(session, { locale, timeZone });
    return session.container?.short_id == null ? name : `${shortSessionId(session.container.short_id)} ${name}`;
  };
}

/** 伝えるセッションと、添えるものの選び方。開いている間の読み直しで、見ている中身を変えない */
function useReportChoice({ snapshot: { params }, feed, told }: Pick<Props, "snapshot" | "feed" | "told">) {
  // ページの名前と PC のバージョンは、一覧を初めて読めた時点のものにする
  const isRead = feed.kind === "ready" && feed.projectsRead !== "reading";
  const [known, setKnown] = useState<SessionFeed | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const targets = reportTargets(feed);
  const here = known === null ? null : pagePlaceOf(params, known);
  if (known === null && isRead) {
    setKnown(feed);
    setChosen(firstTarget(targets, told, params, pagePlaceOf(params, feed)?.projectId ?? null));
  }
  const target = targets.find(({ key }) => key === chosen);
  const isElsewhere = here !== null && target !== undefined && target.projectId !== here.projectId;
  const [picks, setPicks] = useState<Partial<Record<ReportItem, boolean>>>({});
  return {
    known,
    targets,
    target,
    place: here?.place ?? null,
    isElsewhere,
    isPicked: (item: ReportItem) => picks[item] ?? !(item === "place" && isElsewhere),
    pick: (item: ReportItem, picked: boolean) => setPicks((last) => ({ ...last, [item]: picked })),
    choose: (key: string) => {
      setChosen(key);
      // 名前を付けるかは、選んだセッションごとに決め直す
      setPicks(({ place: _place, ...others }) => others);
    },
  };
}

/** 添えるもの。無いものは null */
const partsOf = (state: FrontState, place: ReportParts["place"], runtime: string | null): ReportParts => ({
  page: state.page,
  place,
  errors: state.errors.length === 0 ? null : state.errors,
  api_failures: state.api_failures.length === 0 ? null : state.api_failures,
  notice_presses: state.notice_presses.length === 0 ? null : state.notice_presses,
  versions: { web: state.versions.web, runtime: state.versions.runtime ?? runtime },
});

/** 送れない理由の文の鍵。送れるか、セッションが無いことを欄の中で知らせているときは null */
function blockedReason({ online, hasTargets, isChosen, hasContent, length }: { online: boolean; hasTargets: boolean; isChosen: boolean; hasContent: boolean; length: number }) {
  if (!online) return "report.offline";
  if (!isChosen) return hasTargets ? "report.chooseSession" : null;
  if (!hasContent) return "report.needsText";
  return length > INPUT_ANSWER_MAX ? "report.tooLong" : null;
}

export function ReportDialog({ snapshot, feed, online, busy, kept, told, notes, onSend, onStart, onClose }: Props) {
  const { t } = useI18n();
  const { params, state } = snapshot;
  const [text, setText] = useState(() => String(kept.read(REPORT_DRAFT) ?? ""));
  useEffect(() => kept.write(REPORT_DRAFT, text === "" ? null : text), [kept, text]);
  const { known, targets, target, place, isElsewhere, isPicked, pick, choose } = useReportChoice({ snapshot, feed, told });

  const machineId = params["machineId"] ?? target?.session.machine.machine_id;
  const parts = partsOf(state, place, known?.machines.find((one) => one.machine_id === machineId)?.runtime_version ?? null);
  const hasFailure = (["errors", "api_failures"] as const).some((item) => parts[item] !== null && isPicked(item));
  const hasText = text.trim() !== "";
  const messageOf = (said: string) => reportMessage(said, state.at, parts, isPicked);
  const message = messageOf(!hasText && hasFailure ? t("report.defaultText") : text);
  const left = INPUT_ANSWER_MAX - messageOf("").length - text.trim().length;
  const reason = blockedReason({ online, hasTargets: targets.length > 0, isChosen: target !== undefined, hasContent: hasText || hasFailure, length: message.length });
  const field = useId();
  return (
    <FormDialog
      open
      title={t("report.open")}
      confirmLabel={t("report.send")}
      confirmDisabled={busy || target === undefined || reason !== null}
      onConfirm={() => {
        if (target !== undefined) onSend(target, message);
      }}
      closeLabel={t("report.close")}
      onClose={onClose}
    >
      <div className="nd-report">
        <div className="nd-field">
          <label htmlFor={field}>{t(hasFailure ? "report.textOptional" : "report.text")}</label>
          <textarea id={field} rows={3} value={text} placeholder={t("report.example")} aria-describedby={`${field}-left`} onChange={(event) => setText(event.target.value)} />
          <small className="nd-note" id={`${field}-left`} data-part="report-left">
            {t("report.left", { left: Math.max(0, left) })}
          </small>
        </div>
        <SessionPick feed={feed} online={online} targets={targets} chosen={target?.key ?? ""} onStart={onStart} onChoose={choose} />
        {isElsewhere ? <p className="nd-note" data-part="report-elsewhere">{t("report.elsewhere")}</p> : null}
        <fieldset className="nd-report-items">
          <legend>{t("report.items")}</legend>
          <p className="nd-note">{t("report.itemsNote")}</p>
          <ul>
            {REPORT_ITEMS.map((item) => (
              <PartRow key={item} item={item} parts={parts} picked={isPicked(item)} onPick={(picked) => pick(item, picked)} />
            ))}
          </ul>
          <details>
            <summary>{t("report.raw")}</summary>
            <pre data-part="report-raw">{message}</pre>
          </details>
          <p className="nd-note">{t("report.never")}</p>
        </fieldset>
        {notes}
        {reason === null ? null : <p className="nd-note" role="status" data-part="report-reason">{t(reason)}</p>}
      </div>
    </FormDialog>
  );
}

type PickProps = Pick<Props, "feed" | "online" | "onStart"> & { targets: readonly ReportTarget[]; chosen: string; onChoose: (key: string) => void };

/** 伝えるセッションを、プロジェクトごとに並べて選ぶ欄。選べなければ理由と次にすることを出す */
function SessionPick({ feed, online, targets, chosen, onStart, onChoose }: PickProps) {
  const { t } = useI18n();
  const targetName = useTargetName();
  const field = useId();
  if (targets.length === 0) {
    // つながらず写しも無いときは、送れない理由だけを出す
    if (feed.kind === "uncached" || (feed.kind !== "loading" && !online)) return null;
    return (
      <div className="nd-field" data-part="report-session">
        <b>{t("report.session")}</b>
        {feed.kind === "loading" ? (
          <p className="nd-note" role="status">{t("report.sessionsLoading")}</p>
        ) : (
          <>
            <p role="status">{t(feed.kind === "error" ? "report.sessionsFailed" : "report.sessionsNone")}</p>
            {feed.kind === "error" ? <Button onClick={feed.reload}>{t("common.retry")}</Button> : <Button onClick={onStart}>{t("report.start")}</Button>}
          </>
        )}
      </div>
    );
  }
  const projects = [...new Set(targets.map(({ project }) => project))];
  return (
    <div className="nd-field" data-part="report-session">
      <label htmlFor={field}>{t("report.session")}</label>
      <select id={field} value={chosen} onChange={(event) => onChoose(event.target.value)}>
        {chosen === "" ? <option value="" disabled>{t("report.chooseOption")}</option> : null}
        {projects.map((project) => (
          <optgroup key={project ?? ""} label={project ?? t("report.noProject")}>
            {targets.filter((one) => one.project === project).map((one) => (
              <option key={one.key} value={one.key}>
                {project === null ? targetName(one) : t("report.sessionOption", { name: targetName(one), project })}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </div>
  );
}

/** 添えるもの 1 つ。外したことは、色だけでなくチェックボックスで示す */
function PartRow({ item, parts, picked, onPick }: { item: ReportItem; parts: ReportParts; picked: boolean; onPick: (picked: boolean) => void }) {
  const { t } = useI18n();
  const lines = usePartLines(parts)[item];
  const id = useId();
  if (parts[item] === null) return <li className="nd-note">{t("report.none", { item: t(`report.item.${item}`) })}</li>;
  return (
    <li data-item={item} data-picked={picked}>
      <input type="checkbox" id={id} checked={picked} aria-describedby={`${id}-lines`} onChange={(event) => onPick(event.target.checked)} />
      <div>
        <label htmlFor={id}>{t(`report.item.${item}`)}</label>
        <div id={`${id}-lines`} className="nd-note">
          {lines.map((line, index) => (
            <p key={index}>{line}</p>
          ))}
        </div>
      </div>
    </li>
  );
}

/** 添えるものを、人が読む行にする。時刻は本人の時刻帯で出す */
function usePartLines({ page, place, errors, api_failures: failures, notice_presses: presses, versions }: ReportParts): Record<ReportItem, readonly string[]> {
  const { t, now, locale, timeZone } = useI18n();
  const timeOf = (iso: string) => formatShortDateTime(iso, now(), { locale, timeZone });
  return {
    page: page === null ? [] : [page.name],
    place: place === null ? [] : [[...new Set([place.project, place.repository, place.session])].filter((part) => part !== undefined).join(" ・ ")],
    errors: (errors ?? []).map(({ code, text }) => text ?? code),
    api_failures: (failures ?? []).map(({ operation, status, count, last }) => {
      const values = { operation, status, times: count, at: timeOf(last) };
      return status === 0 ? t("report.failureNetwork", values) : t("report.failure", values);
    }),
    notice_presses: (presses ?? []).map(({ at, windows, focus, opened }) => {
      const focused = Object.entries(focus).map(([result, count]) => `${result} ${count}`).join(" ・ ");
      return t("report.noticePress", { at: timeOf(at), windows: windows ?? t("report.unknown"), focus: focused === "" ? "-" : focused, opened: opened ?? "-" });
    }),
    versions: [t("report.versions", { web: versions.web ?? t("report.unknown"), runtime: versions.runtime ?? t("report.unknown") })],
  };
}
