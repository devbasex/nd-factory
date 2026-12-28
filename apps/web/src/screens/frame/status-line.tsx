import { serviceVersion } from "../../app/service-version.ts";
import { useI18n } from "../../i18n/context.ts";
import type { BarFacts } from "../local/session-list.ts";

// 下端の帯。つながりのほかは、今の値が分かるものだけを出す（facts が null なら、つながりだけ）。
// 右端に nd-factory と、開いている会話の NDF のバージョンを出す。ndf が null（会話を開いていないか、届いていない）なら nd-factory だけを出す。
// 幅が足りなければ、バージョンを先に隠す（ui/styles/frame-widths.css の .nd-bar）
export function StatusLine({ online, facts, ndf }: { online: boolean; facts: BarFacts | null; ndf: string | null }) {
  const { t } = useI18n();
  const service = serviceVersion()?.version ?? null;
  return (
    <>
      <span data-fact="connection">
        <span aria-hidden="true">{online ? "●" : "○"}</span> {t(online ? "frame.bar.online" : "frame.bar.offline")}
      </span>
      {facts === null ? null : (
        <>
          {facts.machines.map((machine) => (
            <span key={machine.id} className="nd-steady" data-fact="machine" data-longest={t("frame.bar.machine", { machine: machine.name, count: 99 })}>
              {t("frame.bar.machine", { machine: machine.name, count: machine.active })}
            </span>
          ))}
          {facts.accounts.map(({ label, fiveHour, sevenDay }) => (
            <span key={label ?? ""} data-fact="account">
              {label ?? t("frame.bar.account")}
              {fiveHour === null ? null : <> {t("local.status.limit5h", { used: String(Math.floor(fiveHour)) })}</>}
              {sevenDay === null ? null : <> {t("local.status.limit7d", { used: String(Math.floor(sevenDay)) })}</>}
            </span>
          ))}
          {service === null ? null : (
            <span data-fact="version">{ndf === null ? t("frame.bar.service", { service }) : t("frame.bar.versions", { service, ndf })}</span>
          )}
        </>
      )}
    </>
  );
}
