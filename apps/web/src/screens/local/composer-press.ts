import type { MouseEvent } from "react";

// 入力欄に触れたまま、会話の中のボタン・リンク・選択肢を押したときのフォーカス。
// 押した時に欄からフォーカスが離れると、狭い幅で隠した行が戻って押す所が動き、離した時に押したことにならない（#1971）

const COMPOSER = ".nd-composer";
const PRESSABLE = "button, a, summary, label:has(input:is([type='radio'], [type='checkbox']))";

/** 欄に触れているときに押した所。欄に触れていないか、押せる所でなければ null */
function pressedFromField({ target }: MouseEvent): HTMLElement | null {
  if (document.activeElement?.matches(`${COMPOSER} textarea`) !== true || !(target instanceof Element)) return null;
  return target.closest<HTMLElement>(PRESSABLE);
}

/** 押している間は、フォーカスを欄に残す */
export function keepFieldFocus(event: MouseEvent): void {
  if (pressedFromField(event) !== null) event.preventDefault();
}

/** 離して押したことになったら、押した所へフォーカスを移す。欄のまわりのボタンなら、欄に残す */
export function passFieldFocus(event: MouseEvent): void {
  const pressed = pressedFromField(event);
  if (pressed === null || pressed.closest(COMPOSER) !== null) return;
  (pressed instanceof HTMLLabelElement ? pressed.control : pressed)?.focus({ preventScroll: true });
}
