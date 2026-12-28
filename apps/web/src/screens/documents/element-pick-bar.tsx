import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { ELEMENTS_MAX } from "../local/attached-elements.ts";
import type { AttachTarget } from "./attach-target.ts";
import { elementName, type PickCommand, type PickedElement, readPickReply } from "./element-pick.ts";

// 共有文書の要素を選ぶ間の、枠とのやり取りと、文書の下の帯（docs/nd-factory/element-pick.md の「操作の流れ」）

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
  attachButton: RefObject<HTMLButtonElement | null>;
  start: () => void;
  /** 選んだものを忘れて、続けて次を選ぶ */
  again: () => void;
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
  const attachButton = useRef<HTMLButtonElement>(null);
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

  // 矢印のキーで選べるように、枠の中へフォーカスを移す。Safari のエンジンは外の枠までしか移さないので、もう一度 Tab を押すと中へ入る
  const begin = useCallback(() => {
    tell("start");
    frame.current?.focus({ preventScroll: true });
    innerOf(frame.current)?.focus();
  }, [frame, tell]);
  const again = useCallback(() => {
    setPicked(null);
    begin();
  }, [begin]);

  useEffect(() => {
    if (!picking) return;
    const onMessage = (event: MessageEvent) => {
      const reply = readPickReply(event, innerOf(frame.current));
      if (reply === null) return;
      if (reply === "unusable") setPicked(reply);
      else if (reply.kind === "ready") begin();
      else if (reply.kind === "cancel") cancel();
      else if (reply.kind === "done") attachButton.current?.focus({ preventScroll: true });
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
  }, [picking, frame, tell, begin, cancel]);

  return { picking, picked, button, attachButton, start, again, stop, cancel, tell };
}

type BarProps = {
  pick: ElementPick;
  target: AttachTarget;
  /** 選んだ要素を添える。more は、続けて次を選ぶか */
  attach: (element: PickedElement, more: boolean) => void;
};

export function ElementPickBar({ pick: { picked, attachButton, cancel, tell }, target: { elements, talk, refusal }, attach }: BarProps) {
  const { t } = useI18n();
  const element = picked === "unusable" ? null : picked;
  const rest = ELEMENTS_MAX - elements.length;
  const message = () => {
    if (refusal !== null) return t(refusal);
    if (rest <= 0) return t("screens.documents.pick.full", { count: ELEMENTS_MAX });
    if (picked === "unusable") return t("screens.documents.pick.unusable");
    if (picked === null) return t("screens.documents.pick.prompt");
    const name = elementName(t, picked);
    return talk === null ? name : t("screens.documents.pick.attachTo", { element: name, session: talk.name });
  };
  const buttonOf = (more: boolean) => (
    <Button
      ref={more ? undefined : attachButton}
      variant={more ? "normal" : "primary"}
      disabled={element === null || talk === null || rest <= (more ? 1 : 0)}
      // 枠の中で押したままの Enter で、確かめる前に添えない
      onKeyDown={(event) => event.key === "Enter" && event.repeat && event.preventDefault()}
      onClick={() => element !== null && attach(element, more)}
    >
      {t(more ? "screens.documents.pick.attachMore" : "screens.documents.pick.attach")}
    </Button>
  );
  return (
    <div className="nd-docs-note nd-docs-pick">
      <p role="status">{message()}</p>
      {buttonOf(false)}
      {buttonOf(true)}
      <Button disabled={element?.can_widen !== true} onClick={() => tell("widen")}>{t("screens.documents.pick.widen")}</Button>
      <Button disabled={element?.can_restore !== true} onClick={() => tell("restore")}>{t("screens.documents.pick.restore")}</Button>
      <Button onClick={cancel}>{t("screens.documents.pick.stop")}</Button>
    </div>
  );
}
