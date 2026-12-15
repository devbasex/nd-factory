import { useI18n } from "../../i18n/context.ts";
import { MoneyText } from "../../ui/money-text.tsx";
import type { BarFacts } from "../local/session-list.ts";

// 下端の帯。つながりのほかは、今の値が分かるものだけを出す（facts が null なら、つながりだけ）
export function StatusLine({ online, facts }: { online: boolean; facts: BarFacts | null }) {
  const { t } = useI18n();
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
          {facts.merged === null ? null : (
            <span data-fact="merged">
              {t("frame.bar.merged", { count: facts.merged.count })} <MoneyText amount={facts.merged.usd} currency="USD" />
            </span>
          )}
        </>
      )}
    </>
  );
}
