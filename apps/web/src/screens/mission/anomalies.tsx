import { Link } from "react-router";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { routePath } from "../../routes/route-table.ts";
import { DetailList } from "../../ui/detail-list.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { bellLabelOf } from "../approvals.tsx";
import type { BellItem } from "../frame/bell-items.ts";
import { StoppedWaiting } from "../waiting-run.tsx";
import type { MissionStatus, UnreachableMachine } from "./summary.ts";

// ミッションモードの最初の画面の異常の行（docs/nd-factory/mission-mode.md の「異常の種類と対策」）。どの行にも、起きたこと・放っておくとどうなるか・推奨する対策と、
// その場で選べる対策を出す。1 件目だけを開き、2 件目からは見出しだけにして畳む。異常は今の値から毎回決めるので、直れば行は自分で消える。
// 対策の操作は「承認待ち・問い合わせ」と同じ部品（waiting-run.tsx）を使い、押した結果も同じ行に出る

type Entry = { key: string; item: BellItem; machine: null } | { key: string; item: null; machine: UnreachableMachine };

type AnomaliesProps = { status: MissionStatus; client: RouteClient<"R2">; io: ScreenIo };

export function Anomalies({ status, client, io }: AnomaliesProps) {
  const { t } = useI18n();
  // つながらない PC は、その PC の全部が分からなくなるので先に出す。ほかは待ち始めた古い順（bellItems の順）
  const entries: Entry[] = [
    ...status.unreachable.map((machine): Entry => ({ key: `unreachable:${machine.machineId}`, item: null, machine })),
    ...status.abnormal.map((item): Entry => ({ key: item.key, item, machine: null })),
  ];
  if (entries.length === 0) return null;
  const title = t("screens.mission.abnormal");
  return (
    <section aria-label={title} data-part="abnormal">
      <h2>{title}</h2>
      <ul className="nd-queue">
        {entries.map((entry, index) => (
          <li key={entry.key} data-row={entry.key} data-anomaly={entry.item?.kind ?? "unreachable"}>
            {index === 0 ? (
              <>
                <Head entry={entry} />
                <Body entry={entry} client={client} io={io} />
              </>
            ) : (
              <details>
                <summary>
                  <Head entry={entry} />
                </summary>
                <Body entry={entry} client={client} io={io} />
              </details>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

// 行の見出し。種類の印・何か・どこか
function Head({ entry }: { entry: Entry }) {
  const { t } = useI18n();
  if (entry.item === null) {
    return (
      <span className="nd-queue-row" data-part="head">
        <StatusBadge tone="failed" labelKey="screens.mission.abnormal" />
        <span data-part="question">{t("screens.mission.anomaly.unreachable.title", { machine: entry.machine.name })}</span>
      </span>
    );
  }
  const { item } = entry;
  return (
    <span className="nd-queue-row" data-part="head">
      <StatusBadge {...bellLabelOf(item).badge} />
      <span data-part="question">{item.title ?? t(`screens.approvals.titles.${item.kind}`)}</span>
      <span className="nd-note">{item.session === null ? item.machine : t("frame.bell.where", { session: item.session, machine: item.machine })}</span>
    </span>
  );
}

// 起きたこと・放っておくと・推奨する対策と、選べる対策
function Body({ entry, client, io }: { entry: Entry; client: RouteClient<"R2">; io: ScreenIo }) {
  const { t, locale, timeZone } = useI18n();
  if (entry.item === null) {
    const { machine } = entry;
    return (
      <div data-part="anomaly">
        <DetailList
          items={[
            { name: t("screens.mission.anomaly.happened"), value: t("screens.mission.anomaly.unreachable.happened", { machine: machine.name }) },
            { name: t("screens.mission.anomaly.ifLeft"), value: t("screens.mission.anomaly.unreachable.blocks") },
            { name: t("screens.mission.anomaly.recommend"), value: t("screens.mission.anomaly.recommends.unreachable") },
          ]}
        />
        <p className="nd-note">
          {machine.lastAt === null ? t("screens.mission.neverReceived") : t("screens.mission.lastReceived", { time: formatDateTime(machine.lastAt, { locale, timeZone }) })}
        </p>
        <p>
          <Link className="nd-link-block" to={routePath("R19")}>
            {t("screens.mission.anomaly.unreachable.open")}
          </Link>
        </p>
      </div>
    );
  }
  const { item } = entry;
  const { about, place } = item;
  const happened =
    about.type === "interrupted"
      ? t(`screens.approvals.detail.interrupted.${about.cause}`)
      : about.type === "failure"
        ? (about.reason ?? t("screens.approvals.detail.noReason"))
        : about.type === "login"
          ? (about.reason ?? t(about.reason === undefined ? "screens.approvals.detail.login" : "screens.approvals.detail.loginExpired"))
          : about.type === "resume"
            ? t("screens.approvals.detail.resume.why")
            : t(`screens.approvals.titles.${item.kind}`);
  const recommend =
    about.type === "login" && about.reason !== undefined
      ? t("screens.mission.anomaly.recommends.loginExpired")
      : about.type === "failure" || about.type === "interrupted"
        ? // 捌く者が人へ回したものは、人がすることをそのまま出す
          (about.escalated?.todo ?? t(`screens.mission.anomaly.recommends.${about.type}`))
        : about.type === "login"
          ? t("screens.mission.anomaly.recommends.login")
          : about.type === "resume"
            ? t("screens.mission.anomaly.recommends.resume")
            : null;
  return (
    <div data-part="anomaly">
      <DetailList
        items={[
          { name: t("screens.mission.anomaly.happened"), value: <span className="nd-plain">{happened}</span> },
          { name: t("screens.mission.anomaly.ifLeft"), value: t(bellLabelOf(item).blocks) },
          ...(recommend === null ? [] : [{ name: t("screens.mission.anomaly.recommend"), value: recommend }]),
        ]}
      />
      {(about.type === "failure" || about.type === "interrupted") && place !== null ? (
        // 外したものは、元の値から外れて自分で消える
        <StoppedWaiting client={client} io={io} item={{ ...item, about, place }} onDismissed={() => {}} returnTo="/" draft />
      ) : null}
      <p>
        <Link className="nd-link-block" to={item.to}>
          {t(about.type !== "login" ? "screens.mission.anomaly.openDetail" : about.reason === undefined ? "screens.approvals.detail.openLogin" : "screens.approvals.detail.openAuth")}
        </Link>
      </p>
    </div>
  );
}
