import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ScreenIo } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import type { Place } from "../shared/place.tsx";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import type { LocalClient, TalkIds, TalkRead } from "./local-session-types.ts";
import type { ComposerPreset } from "./message-composer.tsx";
import { isMessage } from "./message-history.ts";
import type { LocalInput } from "./question-answer.tsx";
import { goesToComposer } from "./session-nav.tsx";

// 手元の会話へ渡した入力（問いへの答えと会話の文）の、取り下げと、応答の停止

/** 取り消した後に欄へ戻す、送った文と画像の枚数 */
type SentText = { text: string; images: number };
/** 会話の文でなければ undefined。別のセッションから届いた文は人の文でないので、欄へ戻さない */
export const sentTextOf = (input: LocalInput | undefined): SentText | undefined =>
  input === undefined || !isMessage(input) ? undefined : { text: input.origin === "session_message" ? "" : input.answers.join("\n"), images: input.images?.length ?? 0 };

/** 送っている途中の文。確定しなかったら putBack で欄へ戻す。確定する前に取り消すと canceller を止める */
export type Flight = { text: string; images: readonly File[]; putBack: () => void; canceller: AbortController };

/** 質問のカードと開始のページから会話の入力欄へ入れる下書き。同じ文を続けて入れても届くよう、入れた回数を添える */
export function useDrafts() {
  const [preset, setPreset] = useState<ComposerPreset | null>(null);
  const put = useCallback((text: string, mode: ComposerPreset["mode"]) => setPreset((last) => ({ text, count: (last?.count ?? 0) + 1, mode })), []);
  // 開始のページで選び直したら、前に選んだ指示の文と入れ替える
  const onFill = useCallback((text: string) => put(text, "replace"), [put]);
  // 質問のカードと承認資料の「質問する」の下書きは、書きかけの後ろへ足す
  const appendDraft = useCallback((text: string) => put(text, "append"), [put]);
  return { preset, onFill, appendDraft };
}

/** 共有文書で要素を添えて来たら、書きかけを変えずに入力欄へ移る */
export function useComposerVisit(location: Place, appendDraft: (text: string) => void): void {
  const composerVisit = goesToComposer(location.state) ? location.key : null;
  useEffect(() => {
    if (composerVisit !== null) appendDraft("");
  }, [composerVisit, appendDraft]);
}

/** 最後に送った応答の停止。一覧に出るまでの間も、止めている途中（stopRequested）とする */
function useStopRequest(inputs: readonly LocalInput[]) {
  const [stopId, setStopId] = useState<string | null>(null);
  const stopListed = stopId !== null && inputs.some((input) => input.input_id === stopId);
  // 一覧に出たら忘れる。中継の切り替えが続いて一覧の範囲から外れた停止を、止めている途中へ戻さない
  useEffect(() => {
    if (stopListed) setStopId(null);
  }, [stopListed]);
  return { setStopId, stopRequested: stopId !== null && !stopListed };
}

/** 取り消しを頼んだ、渡し始めた後の文と、その停止の入力の ID */
type Cancelling = SentText & { messageId: string; stopId: string };

/** 取り消せたか、応答を止めたら、直して送れるよう、文を書きかけの後ろへ足す。止めるものが無かったときは足さない */
function useCancelled(inputs: readonly LocalInput[], action: SettingsAction, appendDraft: (text: string) => void) {
  const [cancelling, setCancelling] = useState<Cancelling | null>(null);
  useEffect(() => {
    if (cancelling === null) return;
    const stateOf = (id: string) => inputs.find((input) => input.input_id === id)?.state;
    const [message, stop] = [stateOf(cancelling.messageId), stateOf(cancelling.stopId)];
    if (message !== "withdrawn" && (stop === undefined || stop === "pending")) return;
    setCancelling(null);
    if (message !== "withdrawn" && stop !== "delivered") return;
    if (cancelling.text.trim() !== "") appendDraft(cancelling.text);
    if (cancelling.images > 0) action.setNote({ key: "local.message.image.notReturned", alert: false });
  }, [cancelling, inputs, appendDraft, action]);
  return setCancelling;
}

type InputsSource = {
  client: LocalClient;
  io: ScreenIo;
  read: TalkRead;
  // 今の会話
  ids: TalkIds;
  returnTo: string;
  // 渡し始めた後の文も取り消せるか
  cancelsHanded: boolean;
  appendDraft: (text: string) => void;
};

export type Withdraw = (inputId: string, done: MessageKey, onWithdrawn?: () => void, sent?: SentText) => void;

/** 渡した入力の一覧と、取り下げ・取り消し・応答の停止 */
export function useTalkInputs({ client, io, read, ids, returnTo, cancelsHanded, appendDraft }: InputsSource) {
  // 問いへの答えと会話の文。どのカードと欄からの操作も、フロントに 1 つの書き込みの入口を通す
  const action = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed", reload: () => void read.readInputs().catch(() => {}) });
  // 取り下げが確定した入力。一覧を読み直すまでの間に、送信中の行へ戻したり、もう一度取り下げたりしない
  const [withdrawnIds, setWithdrawnIds] = useState<ReadonlySet<string>>(new Set());
  const inputs = useMemo(() => read.inputs.map((input) => (withdrawnIds.has(input.input_id) ? { ...input, state: "withdrawn" as const } : input)), [read.inputs, withdrawnIds]);
  const { setStopId, stopRequested } = useStopRequest(inputs);
  const setCancelling = useCancelled(inputs, action, appendDraft);
  const flight = useRef<Flight | null>(null);
  // 途中と結果は、入力欄が読み直した値から出す
  const interrupt = (target: Record<string, string>, onStopping: (stopId: string) => void) =>
    action.run("local_inputs.interrupt", {}, { ids: target }, "local.message.stopping", (item) => {
      const stopId = String(item["input_id"]);
      setStopId(stopId);
      onStopping(stopId);
      action.setNote(null);
    });
  const cancelHanded = (messageId: string, sent: SentText) => {
    // 欄へ戻すのは、PC の結果が届いてから 1 回だけにする
    if (flight.current !== null) flight.current.putBack = () => {};
    interrupt({ ...ids, message_id: messageId }, (stopId) => setCancelling({ ...sent, messageId, stopId }));
  };
  const withdraw: Withdraw = (inputId, done, onWithdrawn, sent) =>
    action.run(
      "local_inputs.withdraw",
      {},
      { ids: { machine_id: ids.machine_id, input_id: inputId } },
      done,
      () => {
        setWithdrawnIds((last) => new Set([...last, inputId]));
        onWithdrawn?.();
      },
      (reason) => {
        // 取り下げる前に PC が渡し始めていた。続けて、PC の側で取り消す
        if (reason !== "already_delivered" || sent === undefined || !cancelsHanded) return false;
        cancelHanded(inputId, sent);
        return true;
      },
    );
  const withdrawMessage = (inputId: string, done: MessageKey, onWithdrawn?: () => void) => withdraw(inputId, done, onWithdrawn, sentTextOf(inputs.find((input) => input.input_id === inputId)));
  const stopResponse = () => interrupt(ids, () => {});
  return { action, inputs, flight, withdraw, withdrawMessage, cancelHanded, stopResponse, stopRequested };
}
