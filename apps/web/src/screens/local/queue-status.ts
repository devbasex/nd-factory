import { useI18n } from "../../i18n/context.ts";
import type { Translator } from "../../i18n/translate.ts";
import { type QueueEntry, type QueueGroup, stepNow, type WaitLabel } from "./queue-view.ts";

// 進捗の行の今の状態の文。組ごとに決めた 1 つの短い語だけにし、理由の全文は実行の詳細で出す

type StatusText = (entry: QueueEntry, t: Translator) => string;
type Step = ReturnType<typeof stepNow>;

const joined = (...parts: (string | null)[]): string => parts.filter((part) => part !== null).join(" ・ ");
const stepOf = ({ run }: QueueEntry): Step => (run === null ? null : stepNow(run));
const placeText = (step: Step, t: Translator): string | null => (step === null || step.place === null ? null : t("local.queue.run.place", step.place));
const labelText: StatusText = ({ state }, t) => ("key" in state ? t(state.key) : state.text);

/** 受け持つ者を添える。役が対応中の行は、狭いラベルで文が切れても役が読めるよう、対応中の文を先に置く（#3179） */
function withHolder({ holder }: QueueEntry, t: Translator, ...parts: (string | null)[]): string {
  if (holder === null) return joined(...parts);
  const held = t(`local.queue.holder.${holder.by}`);
  return holder.by === "plan" ? joined(...parts, held) : joined(held, ...parts);
}

/** 止まった工程。工程が分からなければ、状態の語 */
const stoppedText: StatusText = (entry, t) => {
  const step = stepOf(entry);
  return step === null ? labelText(entry, t) : t("local.queue.summary.stoppedAt", { step: step.label });
};
const failedText: StatusText = (entry, t) => withHolder(entry, t, stoppedText(entry, t), placeText(stepOf(entry), t));
const pausedText: StatusText = (entry, t) => withHolder(entry, t, stoppedText(entry, t));

const runningText: StatusText = (entry, t) => {
  const step = stepOf(entry);
  return step === null ? labelText(entry, t) : joined(step.label, placeText(step, t));
};
const elsewhereText: StatusText = (entry, t) => joined(labelText(entry, t), entry.elsewhereStep);

function waitText(wait: WaitLabel, t: Translator): string {
  if ("text" in wait) return wait.text;
  return wait.issues === "" ? t(wait.key, { issues: "" }) : t("local.queue.summary.blockedBy", { issues: wait.issues });
}

/** 始まるのを待つ行。待つ相手の Issue がある理由を、ほかの理由より先に選ぶ */
const waitingText: StatusText = (entry, t) => {
  const { group, start, verifies, waits } = entry;
  if (verifies !== null) return t("local.queue.summary.verifies", { count: verifies.length });
  if (start !== null && group === "waiting") return t("local.queue.position", { n: start });
  const wait = waits.find((w) => "issues" in w && w.issues !== "") ?? waits[0];
  return wait === undefined ? labelText(entry, t) : waitText(wait, t);
};

const STATUS_TEXTS: Readonly<Record<QueueGroup, StatusText>> = {
  failed: failedText,
  paused: pausedText,
  running: runningText,
  ci_merge: runningText,
  resuming: labelText,
  elsewhere: elsewhereText,
  waiting: waitingText,
  answered: waitingText,
  blocked: waitingText,
  waiting_on: waitingText,
  human_work: waitingText,
  approval_held: labelText,
  asking: labelText,
  handed: labelText,
  verifying: labelText,
  other: labelText,
  done: labelText,
};

/** 同時実行の数と上限。進捗のパネルの頭と、会話の見出しの下の帯で同じ文にする（#3842）。上限を返さない前の NDF では数だけ */
export const slotsText = ({ running, limit }: { running: number; limit: number | null }, t: Translator): string =>
  limit === null ? t("local.queue.slotsNoLimit", { running }) : t("local.queue.slots", { running, limit });

/** 行の今の状態 */
export function useStatus(): (entry: QueueEntry) => string {
  const { t } = useI18n();
  return (entry) => STATUS_TEXTS[entry.group](entry, t);
}
