// 文の欄のカーソルが、見えている 1 行目か最後の行にあるか。折り返した行も 1 行と数える。
// textarea は行の位置を教えないので、同じ幅と字の見えない写しを作って測る

const COPIED = ["font", "letter-spacing", "line-height", "padding", "tab-size", "text-indent", "white-space", "word-break", "overflow-wrap", "direction"];
// 幅の無い字。改行の前と文の終わりに置き、字の無い行でも位置を測れるようにする
const MARK = "​";
const marked = (text: string): string => text.replaceAll("\n", `${MARK}\n`);

export function caretLine(box: HTMLTextAreaElement): { first: boolean; last: boolean } {
  const mirror = document.createElement("div");
  const style = getComputedStyle(box);
  for (const name of COPIED) mirror.style.setProperty(name, style.getPropertyValue(name));
  Object.assign(mirror.style, { position: "absolute", insetBlockStart: "0", visibility: "hidden", boxSizing: "border-box", inlineSize: `${box.clientWidth}px` });
  const text = document.createTextNode(marked(box.value) + MARK);
  mirror.append(text);
  document.body.append(mirror);
  const topAt = (offset: number): number => {
    const range = document.createRange();
    range.setStart(text, offset);
    range.setEnd(text, offset + 1);
    return range.getBoundingClientRect().top;
  };
  const caret = topAt(marked(box.value.slice(0, box.selectionStart)).length);
  // 字の種類で高さが少し違っても同じ行とみなせるよう、行の高さの半分まで許す
  const near = (top: number) => Math.abs(top - caret) < Number.parseFloat(style.lineHeight) / 2;
  const line = { first: near(topAt(0)), last: near(topAt(text.length - 1)) };
  mirror.remove();
  return line;
}
