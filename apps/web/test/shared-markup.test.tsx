import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountMenu } from "../src/screens/frame/account-menu.tsx";
import { WaitingLink } from "../src/screens/frame/waiting-link.tsx";
import { MessageComposer } from "../src/screens/local/message-composer.tsx";
import { PanelToggle } from "../src/screens/local/side-panel.tsx";
import { ReasonField } from "../src/screens/shared/decision.tsx";
import { TextField } from "../src/ui/text-field.tsx";
import { render, unmountAll } from "./support/render.tsx";

// 現状固定（#1101）。ui.css と読み上げが頼る、絵と欄の誤りの文の形を、共通の部品に寄せる前の出力で固定する

afterEach(unmountAll);

const svgOf = (host: HTMLElement) => host.querySelector("svg.nd-icon")?.outerHTML;

describe("枠と会話の絵", () => {
  it("アカウント欄・承認待ちの入口・補助パネルの開閉・送るボタンの絵は、同じ属性を持ち、読み上げに出さない", () => {
    expect(svgOf(render(<AccountMenu name="acme" teams={null} attention={[]} signout={null} place="header" />).host)).toMatchInlineSnapshot(`"<svg class="nd-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8M4 20a8 8 0 0 1 16 0"></path></svg>"`);
    expect(svgOf(render(<WaitingLink items={[]} place="header" />).host)).toMatchInlineSnapshot(`"<svg class="nd-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9a6 6 0 1 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20a2 2 0 0 0 4 0"></path></svg>"`);
    expect(svgOf(render(<PanelToggle open={false} toggle={() => {}} />).host)).toMatchInlineSnapshot(`"<svg class="nd-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M15 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4z"></path></svg>"`);
    const composer = render(<MessageComposer inputs={[]} landed={new Set()} history={() => []} online busy={false} working={false} stopped={false} now={0} delayReason="local.message.delay.unknown" send={vi.fn()} withdraw={vi.fn()} stop={null} stopState={null} resumable approvalPath={null} takesImages={false} />);
    expect(svgOf(composer.host.querySelector<HTMLElement>('button[type="submit"]')!)).toMatchInlineSnapshot(`"<svg class="nd-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"></path></svg>"`);
  });
});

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
