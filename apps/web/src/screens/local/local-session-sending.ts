import type { MessageFeature } from "@nd-factory/contracts/feature-flags";
import { createLogger } from "@nd-factory/core/log";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import type { OneItem, ScreenIo } from "../../app/operations.ts";
import type { DisplayUnit } from "../../transcript/types.ts";
import type { SettingsAction } from "../shared/settings-action.ts";
import { imageFactsOf, uploadImages } from "./attached-images.ts";
import type { Flight, Withdraw } from "./local-session-inputs.ts";
import type { MachineRow, SessionRow, TalkIds } from "./local-session-types.ts";
import { delayReasonOf, type WaitFacts } from "./message-delay.ts";
import { matchDelivered } from "./message-history.ts";
import type { LocalInput } from "./question-answer.tsx";
import { arrangeFlow, placeSent, type Sending, type SentRow } from "./sent-rows.ts";

// 手元の会話の入力欄から送る文と、送った文を会話の流れに並べるまで

// 送った文の行の並びの異常を出す、フロントのログ
const sentLog = createLogger({ request_id: "-", fn: "web", endpoint: "web" });

const messageBody = (text: string, imageIds: readonly string[], feature: MessageFeature | undefined) => ({
  question_id: null,
  answers: text.trim() === "" ? [] : [text],
  ...(imageIds.length === 0 ? {} : { images: imageIds }),
  ...(feature === undefined ? {} : { feature }),
});

type ImageSend = { action: SettingsAction; io: ScreenIo; ids: TalkIds; flight: Flight; setUploading: (uploading: boolean) => void; create: (imageIds: readonly string[]) => void };

/** 画像の要約値 → 送り先 → 直の送信 → 文の作成と続ける。どこかで止まるか取り消せば、文を作らずに、文と画像を欄へ戻す */
function sendImages({ action, io, ids, flight: { images, canceller }, setUploading, create }: ImageSend): void {
  const cancelled = new Promise<never>((_resolve, reject) => canceller.signal.addEventListener("abort", () => reject(canceller.signal.reason)));
  cancelled.catch(() => {});
  const during = async (step: () => Promise<void>) => {
    setUploading(true);
    try {
      await step();
    } catch {
      action.setNote(canceller.signal.aborted ? { key: "local.message.withdrawn", alert: false } : { key: "local.message.image.notSent", alert: true });
    } finally {
      setUploading(false);
    }
  };
  void during(async () => {
    const facts = await Promise.race([imageFactsOf(images), cancelled]);
    action.run("local_input_images.create", { images: facts }, { ids }, "local.message.sent", (item) => {
      action.setNote(null);
      const targets = (item as OneItem<"local_input_images.create">).images;
      void during(async () => {
        canceller.signal.throwIfAborted();
        await Promise.race([uploadImages(io.postForm, targets, images), cancelled]);
        create(targets.map(({ image_id }) => image_id));
      });
    });
  });
}

/** 押してから一覧に出るまでの、送った文（sending）。一覧に出たか、確定しなかったら忘れる */
function useSendingRow(inputs: readonly LocalInput[], flight: RefObject<Flight | null>, busy: boolean) {
  const [sending, setSending] = useState<Sending | null>(null);
  const listed = sending === null ? undefined : inputs.find((input) => input.input_id === sending.inputId);
  useEffect(() => {
    if (sending === null || busy) return;
    if (sending.inputId === null) {
      flight.current?.putBack();
      setSending(null);
    } else if (listed !== undefined) {
      // 取り下げの返事を受け取れなくても、一覧で取り下げたと分かれば、文を欄へ戻す
      if (listed.state === "withdrawn" && flight.current?.canceller.signal.aborted === true) flight.current.putBack();
      setSending(null);
    }
  }, [sending, listed, busy, flight]);
  return { sending, setSending, isListed: listed !== undefined };
}

type SendingSource = { io: ScreenIo; ids: TalkIds; action: SettingsAction; inputs: readonly LocalInput[]; flight: RefObject<Flight | null>; withdraw: Withdraw };

/** 会話の文の送信と、一覧に出るまでの取り消し */
export function useSending({ io, ids, action, inputs, flight, withdraw }: SendingSource) {
  // 送った文の ID から、押した時点で決めた行の鍵を引く表と、鍵の通し番号
  const [sentKeys, setSentKeys] = useState<ReadonlyMap<string, string>>(new Map());
  const sentCount = useRef(0);
  // 画像の要約値を作っているか、一時置き場へ送っている途中。操作の送信の合間なので、action.busy と合わせて見る
  const [uploading, setUploading] = useState(false);
  const busy = action.busy || uploading;
  const { sending, setSending, isListed } = useSendingRow(inputs, flight, busy);
  const send = (text: string, images: readonly File[], onFailed: () => void, feature?: MessageFeature) => {
    const current: Flight = { text, images, putBack: onFailed, canceller: new AbortController() };
    flight.current = current;
    sentCount.current += 1;
    const key = `sent:new-${sentCount.current}`;
    setSending({ key, text, images: images.length, at: new Date(io.clock.epochMs()).toISOString(), inputId: null });
    const create = (imageIds: readonly string[]) =>
      action.run("local_inputs.create", messageBody(text, imageIds, feature), { ids }, "local.message.sent", (item) => {
        // 送ったことは行の状態で分かるので、知らせない
        action.setNote(null);
        const inputId = String(item["input_id"]);
        setSentKeys((last) => new Map([...last, [inputId, key]]));
        setSending((last) => (last === null ? null : { ...last, inputId }));
        if (!current.canceller.signal.aborted) return;
        withdraw(inputId, "local.message.withdrawn", () => {
          current.putBack();
          setSending(null);
        }, { text, images: images.length });
      });
    if (images.length === 0) return create([]);
    sendImages({ action, io, ids, flight: current, setUploading, create });
  };
  // 送った文が一覧に出るまでの取り消し。作成の返事の前なら覚えておき、返事が来たら取り下げる
  const cancel = (putBack: (text: string, images: readonly File[]) => void) => {
    const current = flight.current;
    if (sending === null || current === null) return;
    if (sending.inputId === null) {
      current.putBack = () => putBack(current.text, current.images);
      current.canceller.abort();
      return;
    }
    withdraw(sending.inputId, sending.images === 0 ? "local.message.withdrawn" : "local.message.image.notReturned", () => {
      putBack(current.text, []);
      setSending(null);
    }, { text: current.text, images: sending.images });
  };
  return { sending, isListed, sentKeys, busy, send, cancel };
}

/** 会話に載った入力と、載った時刻 */
export function useLanded(units: readonly DisplayUnit[], inputs: readonly LocalInput[], hasOlder: boolean) {
  return useMemo(() => {
    const { landed, byUnit } = matchDelivered(units, inputs, hasOlder);
    const landedAt = new Map(units.flatMap((unit) => {
      const input = byUnit.get(unit.key);
      return input === undefined ? [] : [[input.input_id, "at" in unit ? unit.at : null] as const];
    }));
    return { landed, landedAt };
  }, [units, inputs, hasOlder]);
}

/** Claude が読んだのに会話ログの発言に当てられない文は、1 つにつき 1 回だけ、ID と画像の枚数をログに残す。文の中身は出さない */
function useMisplacedLog(misplaced: readonly SentRow[]): void {
  const misplacedIds = misplaced.flatMap((row) => (row.inputId === null ? [] : [row.inputId])).join(" ");
  const reported = useRef(new Set<string>());
  useEffect(() => {
    const fresh = misplacedIds.split(" ").filter((id) => id !== "" && !reported.current.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) reported.current.add(id);
    sentLog.warn("フロントから送った文を会話ログの発言に当てられず、送った時刻の位置に並べた", { input_ids: fresh });
  }, [misplacedIds]);
}

/** 応答の途中か、答えを待っている会話か */
export const isMidTurn = (session: SessionRow | null): boolean => session?.state?.kind === "working" || session?.state?.kind === "asking";

type SentFlowSource = {
  // 会話のすべての単位と、流れに描く単位
  units: readonly DisplayUnit[];
  shown: readonly DisplayUnit[];
  inputs: readonly LocalInput[];
  hasOlder: boolean;
  sending: Sending | null;
  sentKeys: ReadonlyMap<string, string>;
  machine: MachineRow | null;
  session: SessionRow | null;
  stopped: boolean;
  held: boolean;
  wait: WaitFacts;
  now: number;
};

/** 送った文は、押した時点で末尾に出し、会話に載った後もその発言に同じ鍵で添えて、行を出し直さない */
export function useSentFlow({ units, shown, inputs, hasOlder, sending, sentKeys, machine, session, stopped, held, wait, now }: SentFlowSource) {
  const placed = placeSent(units, inputs, hasOlder, sending, { now, working: isMidTurn(session), stopped, held, delayReason: delayReasonOf({ machine, session, held }), wait, keys: sentKeys });
  const flow = arrangeFlow(shown, placed.tail);
  useMisplacedLog(flow.misplaced);
  return { placed, items: flow.items };
}
