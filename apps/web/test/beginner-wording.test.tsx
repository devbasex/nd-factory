import { afterEach, describe, expect, it, vi } from "vitest";
import { GuideWording } from "../src/app/guide-wording.tsx";
import { GuideModeContext } from "../src/app/settings-context.ts";
import { createI18n } from "../src/i18n/context.ts";
import { ja } from "../src/i18n/messages.generated.ts";
import { ErrorNotice } from "../src/ui/error-notice.tsx";
import { GuideText } from "../src/ui/guide-text.tsx";
import { ReportProblemContext } from "../src/ui/report-problem.ts";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";

// ビギナーモードの文の部品（#1707、docs/nd-factory/beginner-mode.md の「変わるもの」「フィーチャートグル」）

afterEach(unmountAll);

const BEGINNER = createI18n("ja", "UTC", () => NOW, "beginner");
const { repository, terminal } = ja.terms;

describe("語の説明", () => {
  const text = `${terminal.paired}で${repository.paired}を開く`;

  it("ビギナーモードでは、並べて書いた語を押すと説明が開き、もう一度押すと閉じる", () => {
    const { host } = render(<GuideText text={text} />, BEGINNER);
    expect(host.textContent).toBe(text);
    expect([...host.querySelectorAll("button")].map((button) => button.textContent)).toEqual([terminal.paired, repository.paired]);
    click(buttonNamed(host, repository.paired));
    expect(buttonNamed(host, repository.paired)?.getAttribute("aria-expanded")).toBe("true");
    expect([...host.querySelectorAll('[role="note"]')].map((note) => note.textContent)).toEqual([`${repository.name}: ${repository.meaning}`]);
    click(buttonNamed(host, repository.paired));
    expect(host.querySelector('[role="note"]')).toBeNull();
  });

  it("通常モードでは、文だけを出す", () => {
    const { host } = render(<GuideText text={text} />);
    expect(host.textContent).toBe(text);
    expect(host.querySelector("button")).toBeNull();
  });
});

describe("失敗の説明", () => {
  it("ビギナーモードでは、起きたこと・次にすること（ボタン 1 つ）・畳んだ詳しい記録の順に出す", () => {
    const onRetry = vi.fn();
    const report = vi.fn();
    const { host } = render(
      <ReportProblemContext value={report}>
        <ErrorNotice code="unavailable" onRetry={onRetry} />
      </ReportProblemContext>,
      BEGINNER,
    );
    expect([...host.querySelectorAll("[data-part]")].map((part) => part.getAttribute("data-part"))).toEqual(["failure-happened", "failure-next", "failure-record"]);
    expect(host.querySelector('[data-part="failure-happened"]')?.textContent).toBe(ja.beginner.errors.reason.unavailable);
    const record = host.querySelector<HTMLDetailsElement>('[data-part="failure-record"]')!;
    expect(record.open).toBe(false);
    expect(record.textContent).toContain("unavailable");
    const outside = [...host.querySelectorAll("button")].filter((button) => !record.contains(button));
    expect(outside.map((button) => button.textContent)).toEqual(["もう一度"]);
    click(outside[0]);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("もう一度試せない失敗では、「問題を伝える」を次にすることのボタンにする", () => {
    const { host } = render(
      <ReportProblemContext value={() => {}}>
        <ErrorNotice code="unknown" />
      </ReportProblemContext>,
      BEGINNER,
    );
    expect([...host.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["問題を伝える"]);
    expect(host.querySelector('[data-part="failure-next"] button')).not.toBeNull();
  });
});

describe("トグルと進め方", () => {
  const shown = (on: boolean, mode: "beginner" | "standard") =>
    render(
      <GuideModeContext value={{ mode, show: () => {} }}>
        <GuideWording on={on}>
          <ErrorNotice code="unavailable" />
        </GuideWording>
      </GuideModeContext>,
    ).host.textContent;

  it("トグルが On でビギナーモードのときだけ、ビギナーモードの文を出す", () => {
    expect(shown(true, "beginner")).toContain(ja.beginner.errors.reason.unavailable);
    const standard = ja.errors.reason.unavailable;
    expect([shown(true, "standard"), shown(false, "beginner")]).toEqual([standard, standard]);
  });
});
