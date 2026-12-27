import { useEffect, useEffectEvent, useState } from "react";
import { isAppleBrowser } from "../../app/browser-environment.ts";
import type { MenuKeys } from "../../ui/menu.tsx";

// macOS の Ctrl と文字の組は、入力欄の編集のキー（Ctrl K は行の終わりまでを消す、Ctrl B は 1 文字戻る）なので、取らない
/** Ctrl（macOS は ⌘）とその文字の組か */
export const isShortcut = (event: KeyboardEvent, letter: string, mac = isAppleBrowser()): boolean =>
  event.key.toLowerCase() === letter && !event.altKey && !event.shiftKey && !event.isComposing && event.metaKey === mac && event.ctrlKey === !mac;

/** Ctrl（macOS は ⌘）とその文字の組の、メニューの項目に出す表記。shift は、Shift も押すか */
export const menuKeysOf = (letter: string, { shift = false, mac = isAppleBrowser() }: { readonly shift?: boolean; readonly mac?: boolean } = {}): MenuKeys => ({
  shown: [mac ? "⌘" : "Ctrl", ...(shift ? [mac ? "⇧" : "Shift"] : []), letter].join(" "),
  aria: [mac ? "Meta" : "Control", ...(shift ? ["Shift"] : []), letter].join("+"),
});

/** ファイルの名前の変更のキー。どの OS でも F2 */
export const RENAME_KEYS: MenuKeys = { shown: "F2", aria: "F2" };
export const isRenameKey = (event: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">): boolean => event.key === "F2" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;

/** Ctrl（macOS は ⌘）と文字の組で onPress を呼ぶ。返すのは、フロントに出すキーの名前。active が偽の間は取らない */
export function useShortcut(letter: string, onPress: () => void, active = true): string {
  const [mac] = useState(isAppleBrowser);
  const press = useEffectEvent(onPress);
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isShortcut(event, letter, mac)) return;
      event.preventDefault();
      // 確認などのダイアログに答えている途中では、後ろのページを変えず、上に重ねて開かない
      if (document.querySelector("dialog[open]") === null) press();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [letter, mac, active]);
  return mac ? `⌘${letter.toUpperCase()}` : `Ctrl ${letter.toUpperCase()}`;
}
