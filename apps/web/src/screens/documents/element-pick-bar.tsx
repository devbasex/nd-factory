import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { type PickCommand, type PickedElement, readPickReply } from "./element-pick.ts";

// 共有文書の要素を選ぶ間の、枠とのやり取りと、文書の下の帯（docs/nd-factory/element-pick.md の「操作の流れ」）

// 帯に出す文の長さ（字）
const NAME_MAX = 24;

/** 選ぶ部品が動く、中の枠。まだ読み込まれていなければ null */
function innerOf(frame: HTMLIFrameElement | null): Window | null {
  const outer = frame?.contentWindow ?? null;
  // 別の origin の枠に、無い番号を聞くと例外になる
  return outer !== null && outer.length > 0 ? outer[0]! : null;
}

export type ElementPick = {
  picking: boolean;
  picked: PickedElement | "unusable" | null;
  button: RefObject<HTMLButtonElement | null>;
  start: () => void;
  /** 選ぶのをやめる。フォーカスは動かさない */
  stop: () => void;
  /** 人が選ぶのをやめる。フォーカスを「要素を選ぶ」へ戻す */
  cancel: () => void;
  tell: (kind: PickCommand["kind"]) => void;
};

/** frame は二重の枠の外の枠。allowed が偽になったら、選ぶのをやめる */
export function useElementPick(frame: RefObject<HTMLIFrameElement | null>, allowed: boolean): ElementPick {
  const [wanted, setWanted] = useState(false);
  const [picked, setPicked] = useState<ElementPick["picked"]>(null);
  const button = useRef<HTMLButtonElement>(null);
  const picking = wanted && allowed;
  const tell = useCallback<ElementPick["tell"]>((kind) => innerOf(frame.current)?.postMessage({ nd: "element-pick", kind } satisfies PickCommand, "*"), [frame]);
  const start = useCallback(() => {
    setPicked(null);
    setWanted(true);
  }, []);
  const stop = useCallback(() => {
    setPicked(null);
    setWanted(false);
  }, []);
  const cancel = useCallback(() => {
    stop();
    button.current?.focus({ preventScroll: true });
  }, [stop]);

  useEffect(() => {
    if (!picking) return;
    // 矢印のキーで選べるように、枠の中へフォーカスを移す。Safari のエンジンは外の枠までしか移さないので、もう一度 Tab を押すと中へ入る
    const begin = () => {
      tell("start");
      frame.current?.focus({ preventScroll: true });
      innerOf(frame.current)?.focus();
    };
    const onMessage = (event: MessageEvent) => {
      const reply = readPickReply(event, innerOf(frame.current));
      if (reply === null) return;
      if (reply === "unusable") setPicked(reply);
      else if (reply.kind === "ready") begin();
      else if (reply.kind === "cancel") cancel();
      else setPicked(reply);
    };
    // 会話の「Esc で応答を止める」より先に受け、既定の動きを止めて、選ぶのをやめるだけにする
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || document.querySelector("dialog[open]") !== null) return;
      event.preventDefault();
      cancel();
    };
    window.addEventListener("message", onMessage);
    window.addEventListener("keydown", onKey, true);
    // 帯が文書の下の端を隠さない所まで送る
    frame.current?.scrollIntoView({ block: "nearest" });
    // 動かしている枠はもう読み込まれている。これから読み込む枠は、ready が届いてから始める
    begin();
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("keydown", onKey, true);
      tell("stop");
    };
  }, [picking, frame, tell, cancel]);

  return { picking, picked, button, start, stop, cancel, tell };
}

const shorten = (text: string) => ([...text].length > NAME_MAX ? `${[...text].slice(0, NAME_MAX).join("")}…` : text);

export function ElementPickBar({ pick: { picked, cancel, tell } }: { pick: ElementPick }) {
  const { t } = useI18n();
  const element = picked === "unusable" ? null : picked;
  const message = () => {
    if (picked === "unusable") return t("screens.documents.pick.unusable");
    if (picked === null) return t("screens.documents.pick.prompt");
    const { text, selector, width, height } = picked;
    return text === "" ? t("screens.documents.pick.pickedPlace", { name: selector, width, height }) : t("screens.documents.pick.pickedText", { name: shorten(text), width, height });
  };
  return (
    <div className="nd-docs-note nd-docs-pick">
      <p role="status">{message()}</p>
      <Button disabled={element?.can_widen !== true} onClick={() => tell("widen")}>{t("screens.documents.pick.widen")}</Button>
      <Button disabled={element?.can_restore !== true} onClick={() => tell("restore")}>{t("screens.documents.pick.restore")}</Button>
      <Button onClick={cancel}>{t("screens.documents.pick.stop")}</Button>
    </div>
  );
}
