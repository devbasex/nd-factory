import { attr, finder } from "@medv/finder";
import type { PickCommand, PickReply } from "./element-pick.ts";

// 共有文書の枠の中で動く、要素を選ぶ部品（docs/nd-factory/element-pick.md）。scripts/element-picker-plugin.ts が 1 つの文字列に束ね、
// html-frame.tsx が文書のスクリプトより前に入れる。フロントのモジュールは型だけを読む。送るのは選んだものの値だけで、添えることは頼めない

const TEXT_MAX = 200;
// 押したまま動いた幅がこれより小さければ、送ったのでなく押したと数える（px）
const TAP_SLOP = 10;
// 選んでいる間、文書に渡さない出来事
const HELD = ["pointerdown", "pointerup", "pointermove", "mousedown", "mouseup", "click", "auxclick", "dblclick", "contextmenu", "dragstart", "touchstart", "touchend", "submit", "keydown", "keypress", "keyup", "beforeinput", "input", "change"];
// 既定の動きは止めない出来事。触り始めを止めると指で送れず、キーを止めると Tab で枠から出られない
const KEEP_DEFAULT = new Set(["pointerdown", "touchstart", "keydown", "keypress", "keyup"]);

type Way = "firstElementChild" | "nextElementSibling" | "previousElementSibling";

// 文書のスクリプトが parent を書き換える前に控える。間に、ほかのページへ移るのを止める外の枠がある
const host = window.parent.parent;
// 文書のスクリプトから見えないようにする。元の HTML の並びにも戻る
document.currentScript?.remove();

let picking = false;
// 押したか矢印で移った要素と、そこから広げた今の要素
let base: Element | null = null;
let now: Element | null = null;
let pressed: { x: number; y: number } | null = null;

// 文書の見た目の指定に当たらない名前にする。popover にして、文書の開いたダイアログより上に出す
const box = document.createElement("nd-element-pick");
box.popover = "manual";

const send = (reply: PickReply) => host.postMessage(reply, "*");

function place(element: Element): void {
  const { left, top, width, height } = element.getBoundingClientRect();
  box.style.cssText = `all:initial;position:fixed;pointer-events:none;box-sizing:border-box;border:2px solid #c2410c;background:#fb923c33;left:${left}px;top:${top}px;width:${width}px;height:${height}px`;
}

function mark(element: Element): void {
  place(element);
  if (!box.isConnected) document.documentElement.append(box);
  // 出し直すと、後から開いたダイアログよりも上になる
  box.hidePopover();
  box.showPopover();
}

// 入力欄に打ち込まれた値は読まない
function textOf(element: Element): string {
  const words = [element instanceof HTMLElement ? element.innerText : element.textContent, ...["aria-label", "placeholder", "alt"].map((name) => element.getAttribute(name))];
  const text = words.map((word) => (word ?? "").replace(/\s+/g, " ").trim()).find((word) => word !== "") ?? "";
  // 絵文字などの途中で切ったら、残った半分を落とす
  return text.slice(0, TEXT_MAX).replace(/[\uD800-\uDBFF]$/, "");
}

// 枠に渡す前に書き直したリンクの属性は、元の HTML と違うので使わない。見つからなければ空にし、フロントの検査に捨てさせる
function selectorOf(element: Element): string {
  try {
    return finder(element, { attr: (name, value) => name !== "href" && name !== "rel" && attr(name, value) });
  } catch {
    return "";
  }
}

function choose(element: Element): void {
  now = element;
  mark(element);
  const { width, height } = element.getBoundingClientRect();
  send({
    nd: "element-pick",
    kind: "picked",
    selector: selectorOf(element),
    text: textOf(element),
    width: Math.round(width),
    height: Math.round(height),
    frame_width: window.innerWidth,
    can_widen: element !== document.body,
    can_restore: element !== base,
  });
}

function widen(): void {
  const parent = now === document.body ? null : now?.parentElement;
  if (parent != null) choose(parent);
}

function restore(): void {
  let at = base;
  while (at !== null && at !== now && at.parentElement !== now) at = at.parentElement;
  if (at !== null) choose(at);
}

// 隣か最初の子へ移る。見えない要素は飛ばし、無ければ動かない
function go(from: Element | null, way: Way): void {
  const next = way === "previousElementSibling" ? way : "nextElementSibling";
  let at = from?.[way] ?? null;
  while (at !== null && (at === box || at.getClientRects().length === 0)) at = at[next];
  if (at === null) return;
  base = at;
  choose(at);
}

function reset(isPicking: boolean): void {
  picking = isPicking;
  base = now = pressed = null;
  box.remove();
}

const KEYS: Readonly<Record<string, () => void>> = {
  ArrowUp: widen,
  ArrowDown: () => go(now ?? document.body, "firstElementChild"),
  ArrowRight: () => go(now, "nextElementSibling"),
  ArrowLeft: () => go(now, "previousElementSibling"),
  Enter: () => {
    if (now !== null) send({ nd: "element-pick", kind: "done" });
  },
  Escape: () => send({ nd: "element-pick", kind: "cancel" }),
};

function onKey(event: KeyboardEvent): void {
  const step = KEYS[event.key];
  if (step === undefined || event.isComposing) return;
  event.preventDefault();
  step();
  if (now === null) return;
  now.scrollIntoView({ block: "nearest", inline: "nearest" });
  place(now);
}

function elementAt({ clientX, clientY }: PointerEvent): Element {
  const element = document.elementFromPoint(clientX, clientY);
  return element === null || element === document.documentElement ? document.body : element;
}

function onPointer(event: PointerEvent): void {
  if (event.type === "pointerdown") pressed = { x: event.clientX, y: event.clientY };
  if (event.type === "pointermove" && event.pointerType === "mouse" && now === null) mark(elementAt(event));
  if (event.type !== "pointerup" || pressed === null) return;
  const moved = Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y);
  pressed = null;
  if (moved >= TAP_SLOP) return;
  // 押した既定の動きを止めているので、続けて矢印で選べるように、自分でフォーカスを受ける
  window.focus();
  base = elementAt(event);
  choose(base);
}

for (const type of HELD) {
  window.addEventListener(
    type,
    (event) => {
      if (!picking) return;
      event.stopImmediatePropagation();
      if (event.cancelable && !KEEP_DEFAULT.has(type)) event.preventDefault();
      if (type === "keydown") onKey(event as KeyboardEvent);
      if (type.startsWith("pointer")) onPointer(event as PointerEvent);
    },
    { capture: true, passive: false },
  );
}
for (const type of ["scroll", "resize"]) {
  window.addEventListener(type, () => {
    if (now !== null) place(now);
  }, true);
}

const COMMANDS: Readonly<Record<PickCommand["kind"], () => void>> = { start: () => reset(true), stop: () => reset(false), widen, restore };
window.addEventListener(
  "message",
  (event: MessageEvent<PickCommand | null>) => {
    if (event.source !== host || event.data?.nd !== "element-pick") return;
    event.stopImmediatePropagation();
    COMMANDS[event.data.kind]();
  },
  true,
);
send({ nd: "element-pick", kind: "ready" });
