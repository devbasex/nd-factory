// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { afterEach, describe, expect, it } from "vitest";
import { type Approval, Material } from "../src/screens/shared/approval-material.tsx";
import { AskText } from "../src/screens/shared/ask-material.tsx";
import { DecisionOutline } from "../src/screens/shared/decision-outline.tsx";
import { RemainingNote } from "../src/screens/shared/truncated-note.tsx";
import { render, unmountAll } from "./support/render.tsx";

// 質問と検証依頼の、リンクの資料と、切った項目の名前・減らした数（#3484）。値はどれも作り物

afterEach(unmountAll);

const SAMPLES = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map((s) => s.item);
const sampleOf = (gate: Approval["gate"]): Approval => SAMPLES.find((a) => a.gate === gate && a.relay === null)!;
type ApprovalMaterial = NonNullable<Approval["material"]>;
const withMaterial = (approval: Approval, over: Partial<ApprovalMaterial>): Approval => ({ ...approval, material: { ...approval.material!, ...over } });
const CUT = "途中で切った項目";

describe("切った項目の名前", () => {
  it.each(["ask", "verify"] as const)("切っていなければ出さない（%s）", (gate) => {
    expect(render(<Material approval={sampleOf(gate)} />).host.textContent).not.toContain(CUT);
  });

  it("質問の切った項目をフロントの名前で出し、件数を減らした項目には減らした数を添える", () => {
    const { host } = render(<Material approval={withMaterial(sampleOf("ask"), { truncated: ["question", "findings"], omitted: [{ name: "findings", count: 3 }] })} />);
    expect(host.textContent).toContain(`${CUT}: 決めること, 分かったこと（ほか 3 件は省略）`);
  });

  it("検証依頼の切った項目をフロントの名前で出す", () => {
    const { host } = render(<Material approval={withMaterial(sampleOf("verify"), { truncated: ["why_you", "steps"] })} />);
    expect(host.textContent).toContain(`${CUT}: 理由, 手順`);
  });
});

describe("直しの番号（#3581）", () => {
  const noteOf = (gate: "ask" | "verify", revision: number | undefined) => {
    const approval = sampleOf(gate);
    const material = { ...approval.material![gate]!, revision };
    return render(<DecisionOutline approval={withMaterial(approval, { [gate]: material })} />).host.querySelector('[data-part="revision"]');
  };

  it.each(["ask", "verify"] as const)("直した依頼に、何回目の直しの後の内容かを出す（%s）", (gate) => {
    expect(noteOf(gate, 3)?.textContent).toContain("3 回目の直しの後");
  });

  it.each([0, undefined])("直していないか、番号の無い依頼には出さない: %s", (revision) => {
    expect(noteOf("ask", revision)).toBeNull();
  });
});

describe("上限で切った一覧の残り（#3566）", () => {
  const shown = (remaining: number | undefined) => render(<RemainingNote remaining={remaining} all={<a href="https://github.com/acme/api">GitHub で全部を見る</a>} />).host;

  it("残りの数と、全部を見る方法を出す", () => {
    const host = shown(1_200);
    expect(host.textContent).toContain("1,200 件");
    expect(host.querySelector("a")?.textContent).toBe("GitHub で全部を見る");
  });

  it.each([undefined, 0])("残りの数が届いていないか、切っていなければ出さない: %s", (remaining) => {
    expect(shown(remaining).textContent).toBe("");
  });
});

describe("リンクの資料", () => {
  const ask = sampleOf("ask").material!.ask!;
  const link = { kind: "link" as const, ref: "請求の一覧", command: null, note: null, url: "https://github.com/acme/api/pull/7", excerpt: "", clipped: false, redacted: false };
  const linked = { ...ask, evidence: [...ask.evidence, link] };
  const approval = withMaterial(sampleOf("ask"), { ask: linked });
  const hrefs = (host: HTMLElement) => [...host.querySelectorAll("a")].map((a) => a.getAttribute("href"));

  it("読む資料と根拠のタブの両方から開ける", () => {
    const outline = render(<DecisionOutline approval={approval} />);
    expect(outline.host.textContent).toContain(link.ref);
    expect(hrefs(outline.host)).toContain(link.url);
    expect(hrefs(render(<Material approval={approval} />, {}, "/?tab=evidence").host)).toContain(link.url);
  });

  it("根拠のタブで、GitHub の資料は「GitHub で開く」、ほかのサイトの資料は URL を文字にして開く", () => {
    const labelOf = (url: string) => {
      const { host } = render(<Material approval={withMaterial(sampleOf("ask"), { ask: { ...ask, evidence: [{ ...link, url }] } })} />, {}, "/?tab=evidence");
      return [...host.querySelectorAll("a")].find((a) => a.getAttribute("href") === url)?.textContent;
    };
    expect(labelOf(link.url)).toBe("GitHub で開く");
    expect(labelOf("https://docs.example.com/guide?a=1")).toBe("https://docs.example.com/guide?a=1");
  });

  it("見出しと同じ語が文にあっても、リンクにしない", () => {
    expect(render(<AskText text="請求の一覧を絞り込む" ask={linked} />).host.querySelector("a")).toBeNull();
  });
});
