import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { CapacityNote } from "../shared/capacity-note.tsx";

type Problem = NonNullable<ListRow<"session_containers.list">["problem"]>;

// 待てば空くときの、今どうなっているか。storage_low は、空きは足りていて、停止の段階から戻るのを待っている
const WAITING: Partial<Record<Problem["code"], MessageKey>> = {
  storage_reserving: "local.env.waiting.storage_reserving",
  storage_low: "local.env.waiting.storage_recovering",
};

/** 始めるか再開する指示が通らなかった理由の文。待てば空くときは、自動で続くか、again のボタンをもう一度押すのかを添え、待っても通らない上限のときは、今の値・上限・減らし方を添える。どちらの欄も無ければ理由だけを出す */
export function StartProblem({ problem: { code, waiting, capacity }, again }: { problem: Problem; again: MessageKey }) {
  const { t } = useI18n();
  if (waiting !== undefined) {
    return (
      <>
        <p>{t(WAITING[code] ?? reasonKey(code))}</p>
        <p data-part="start-waiting">{waiting.resumes ? t("local.start.limit.resumes") : t("local.start.limit.again", { action: t(again) })}</p>
      </>
    );
  }
  // 理由の文は「待てば始められる」と読めるので、待っても通らないときは替える
  return (
    <>
      <p>{t(capacity === undefined ? reasonKey(code) : "local.start.limit.short")}</p>
      {capacity === undefined ? null : <CapacityNote capacity={capacity} />}
    </>
  );
}
