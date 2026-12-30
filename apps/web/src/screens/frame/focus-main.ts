/** 中身の本文（main。無い横のパネルでは、パネルの欄）へ、スクロールせずにフォーカスを移す。移せなければ偽 */
export function focusMain(within: ParentNode | null | undefined): boolean {
  const main = within?.querySelector<HTMLElement>("main") ?? within?.querySelector<HTMLElement>("aside[tabindex]");
  main?.focus({ preventScroll: true });
  return main != null && document.activeElement === main;
}
