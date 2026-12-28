import { afterEach, describe, expect, it } from "vitest";
import { ReasonField } from "../src/screens/shared/decision.tsx";
import { TextField } from "../src/ui/text-field.tsx";
import { render, unmountAll } from "./support/render.tsx";

// 見た目（ui/styles/）と読み上げが頼る、欄の誤りの文の形（#1101）

afterEach(unmountAll);

describe("欄の誤りの文", () => {
  it.each([
    ["1 行の欄", <TextField key="a" label="名前" value="" onChange={() => {}} errorKey="errors.reason.unknown" />, "input"],
    ["複数行の欄", <TextField key="b" label="本文" value="" onChange={() => {}} errorKey="errors.reason.unknown" multiline />, "textarea"],
    ["理由の欄", <ReasonField key="c" id="nd-reason" label="理由" value="" onChange={() => {}} errorKey="errors.reason.unknown" />, "textarea"],
  ])("%s は、欄の直後に欄と結んだ文を出す", (_name, node, field) => {
    const { host } = render(node);
    const error = host.querySelector(`.nd-field > ${field} + span.nd-error`)!;
    expect(error.textContent).toBe("処理できませんでした");
    expect(error.hasAttribute("role")).toBe(false);
    expect(host.querySelector(field)!.getAttribute("aria-describedby")).toBe(error.id);
  });

  it("誤りが無ければ、文も結び付けも出さない", () => {
    const { host } = render(<ReasonField id="nd-reason" label="理由" value="" onChange={() => {}} errorKey={undefined} />);
    expect(host.querySelector(".nd-error")).toBeNull();
    expect(host.querySelector("textarea")!.hasAttribute("aria-describedby")).toBe(false);
  });
});
