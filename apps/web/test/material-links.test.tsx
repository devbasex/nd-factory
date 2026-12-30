// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Approval, Material } from "../src/screens/shared/approval-material.tsx";
import { DecisionOutline } from "../src/screens/shared/decision-outline.tsx";
import type { DesignRow, KnownDesign } from "../src/screens/shared/design-material.tsx";
import { buttonNamed, click, render, unmountAll, until } from "./support/render.tsx";

// 承認と問い合わせの資料の開き方と、開けない資料の理由（#3491）。値はどれも作り物

afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
});

const SAMPLES = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map((s) => s.item);
const sampleOf = (gate: Approval["gate"]): Approval => SAMPLES.find((a) => a.gate === gate && a.relay === null)!;
type ApprovalMaterial = NonNullable<Approval["material"]>;
type AskEvidence = NonNullable<ApprovalMaterial["ask"]>["evidence"][number];
const withMaterial = (approval: Approval, over: Partial<ApprovalMaterial>): Approval => ({ ...approval, material: { ...approval.material!, ...over } });
const askWith = (...evidence: AskEvidence[]): Approval => withMaterial(sampleOf("ask"), { ask: { ...sampleOf("ask").material!.ask!, evidence } });
const verifyWith = (open: string): Approval => {
  const verify = sampleOf("verify").material!.verify!;
  return withMaterial(sampleOf("verify"), { verify: { ...verify, steps: [{ ...verify.steps[0]!, open }] } });
};
const evidence = (over: Partial<AskEvidence>): AskEvidence => ({ kind: "file", ref: "docs/a.md", command: null, note: null, url: null, excerpt: "", clipped: false, redacted: false, ...over });
const pressable = (host: Element) => [...host.querySelectorAll("a, button.nd-link-button")];
const textsOf = (host: Element) => pressable(host).map((e) => e.textContent);

const URLS = [
  ["ブランチの名前で指したファイル", "https://github.com/acme/api/blob/main/docs/a.md"],
  ["フォルダ", "https://github.com/acme/api/tree/main/docs"],
  ["リリース", "https://github.com/acme/api/releases/tag/v1.0.0"],
  ["比較", "https://github.com/acme/api/compare/v1.0.0...v1.1.0"],
  ["リポジトリの先頭", "https://github.com/acme/api"],
  ["共有文書", `${window.location.origin}/p/prj_01890a5d-ac96-774b-bcce-0000000000b1/docs?doc=doc_01890a5d-ac96-774b-bcce-0000000000d1`],
  ["公式の文書", "https://docs.example.com/guide/?a=1#top"],
  ["localhost", "http://localhost:5173/tenants"],
] as const;

describe("文の中の URL は、どの依頼でもそのまま出て押せる", () => {
  describe.each(URLS)("%s", (_name, url) => {
    it.each([
      ["質問", () => <DecisionOutline approval={withMaterial(sampleOf("ask"), { ask: { ...sampleOf("ask").material!.ask!, findings: [`見る ${url} を`] } })} />],
      ["設計の承認", () => <Material approval={withMaterial(sampleOf("design"), { summary: `見る ${url} を` })} />],
      ["リリースの承認", () => <Material approval={withMaterial(sampleOf("release"), { summary: `見る ${url} を` })} />],
      ["検証依頼", () => <Material approval={verifyWith(`見る ${url} を`)} />],
    ])("%s", (_gate, element) => {
      expect(textsOf(render(element()).host)).toContain(url);
    });
  });

  it("手元のマシンの URL は、行き先を確かめてから開く", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { host } = render(<Material approval={verifyWith("http://localhost:5173/tenants")} />);
    click(pressable(host).find((e) => e.textContent === "http://localhost:5173/tenants")!);
    expect(open).not.toHaveBeenCalled();
    expect(document.querySelector("dialog, [role='dialog'], [role='alertdialog']")?.textContent).toContain("http://localhost:5173/tenants");
  });
});

describe("資料の開き方", () => {
  const documentsOf = (approval: Approval) => render(<DecisionOutline approval={approval} />).host.querySelector('[data-outline="documents"]')!;
  const evidenceTab = (approval: Approval) => render(<Material approval={approval} />, {}, "/?tab=evidence").host.querySelector('[data-part="ask-evidence"]')!;

  it("GitHub の資料は GitHub の URL で、共有文書はフロントの共有文書のページで開く", () => {
    const [github, shared] = [URLS[0][1], URLS[5][1]];
    for (const place of [documentsOf, evidenceTab]) {
      const links = [...place(askWith(evidence({ url: github }), evidence({ kind: "link", ref: "設計", url: shared }))).querySelectorAll("a")];
      expect(links.map((a) => [a.getAttribute("href"), a.getAttribute("target")])).toEqual([
        [github, "_blank"],
        [shared.slice(window.location.origin.length), null],
      ]);
    }
  });

  it("URL の無いファイルは、GitHub の URL を補わず、押せない形で、理由と質問に載っている中身を出す", () => {
    const approval = askWith(evidence({ excerpt: "まだ push していない中身" }));
    for (const place of [documentsOf, evidenceTab]) {
      const host = place(approval);
      expect(host.textContent).toContain("リンクでは開けません");
      expect(host.textContent).toContain("まだ push していない中身");
      expect(host.textContent).not.toContain("抜粋もありません");
      expect(host.querySelector("a")).toBeNull();
    }
  });

  it.each(["https://docs.example.com/[redacted]/a", "https://docs.example.com/%5Bredacted%5D/a"])("根拠の URL に伏せた印が入っていれば（%s）、押せない形で、理由と抜粋を出す", (url) => {
    const approval = askWith(evidence({ kind: "link", ref: "手順", url, excerpt: "載っている中身" }));
    for (const place of [documentsOf, evidenceTab]) {
      const host = place(approval);
      expect(host.textContent).toContain("リンクでは開けません");
      expect(host.textContent).toContain("載っている中身");
      expect(host.querySelector("a")).toBeNull();
    }
  });

  it("URL の無い Issue は、番号で行き先が決まるので、どちらの所からも GitHub で開ける", () => {
    const approval = askWith(evidence({ kind: "issue", ref: "acme/api#34" }));
    for (const place of [documentsOf, evidenceTab]) {
      const host = place(approval);
      expect([...host.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://github.com/acme/api/issues/34"]);
      expect(host.textContent).not.toContain("リンクでは開けません");
    }
  });

  it("コマンドの出力と、抜粋も無い資料には、それぞれの理由を出す", () => {
    const text = documentsOf(askWith(evidence({ kind: "output", ref: "npm test", excerpt: "1 passed" }), evidence({}))).textContent;
    expect(text).toContain("コマンドの出力なので、開くリンクはありません");
    expect(text).toContain("リンクでは開けません。抜粋もありません");
  });

  it.each([
    ["質問", (text: string) => withMaterial(sampleOf("ask"), { ask: { ...sampleOf("ask").material!.ask!, findings: [text] } })],
    ["検証依頼", verifyWith],
    ["設計の承認", (text: string) => withMaterial(sampleOf("design"), { summary: text })],
  ])("%s の、伏せた値の入った URL は、押せない形で理由を出し、前後の文は残す", (_name, approvalOf) => {
    const url = "https://staging.example.com/[redacted]/list";
    const approval = approvalOf(`前 ${url} 後`);
    const { host } = render(<><DecisionOutline approval={approval} /><Material approval={approval} /></>);
    expect(host.textContent).toContain(`前 ${url}（値を隠したため、このリンクは開けません） 後`);
    expect(textsOf(host).filter((text) => text?.includes("staging.example.com"))).toEqual([]);
  });

  it("検証依頼の取り次ぎの資料でも、開けない資料の出し方は質問と同じになる", () => {
    const relayed = SAMPLES.find((a) => a.gate === "ask" && a.relay !== null)!;
    const relay = { ...relayed.relay!, evidence: [{ ...evidence({ excerpt: "載っている中身" }), kind: "file" as const, title: "手順" }] };
    const [verify, ask] = [sampleOf("verify"), sampleOf("ask")].map((approval) => documentsOf({ ...approval, relay }).textContent);
    expect(verify).toContain("リンクでは開けません");
    expect(verify).toContain("載っている中身");
    expect(verify).toBe(ask);
  });
});

// 自由な文を出す項目ごとに、name を渡して作った文を入れた承認。names は、そのうち承認の詳細に出るはずの項目
type Say = (name: string) => string;
const COMMON = ["unverified.what", "unverified.impact", "rollback", "reask", "onGithub", "confirmations", "into"];
const common = (say: Say): Partial<ApprovalMaterial> => ({
  unverified: { state: "known", items: [{ what: say("unverified.what"), impact: say("unverified.impact") }] },
  rollback: { state: "known", steps: say("rollback"), minutes: 5, data_change: false },
  on_github: say("onGithub"),
  confirmations: say("confirmations"),
});
const mergeOf = (say: Say, over: Partial<NonNullable<ApprovalMaterial["merge"]>>): ApprovalMaterial["merge"] => ({ into: say("into"), head: null, reask: say("reask"), risks: [], pulls: [], deploys_checked: [], ...over });
const change = (say: Say): Partial<ApprovalMaterial> => ({
  behavior_change: { state: "known", before: say("before"), after: say("after") },
  impact: {
    state: "known",
    changed: [say("changed")],
    api: { result: "changed", detail: say("api") },
    data: { result: "unchanged", detail: say("data") },
    config: { result: "unchecked", detail: say("config") },
  },
  criteria: { state: "known", items: [{ criterion: say("criterion"), met: true, test: say("test") }] },
});
const CHANGE = ["before", "after", "changed", "api", "data", "config", "criterion", "test"];
const rowsOf = (gate: "design" | "release", say: Say): DesignRow[] => {
  const known = sampleOf(gate).material!.designs!.find((row): row is KnownDesign => row.state === "known" && row.chapters.length > 0)!;
  const { approved: _, ...base } = known;
  const place = { issue: null, title: null };
  return [
    { ...base, detail: say("designDetail"), chapters: [{ ...known.chapters[0]!, change: say("chapter") }], mocks: [] },
    { ...place, state: "none", pr: 901, detail: say("designNone") },
    { ...place, state: "unavailable", pr: 902, reason: say("designUnavailable") },
  ];
};

const GATES: [string, readonly string[], (say: Say) => Approval][] = [
  [
    "設計",
    [...COMMON, ...CHANGE, "acceptance", "pulls", "reviewSkipped", "chapter", "designNone", "designUnavailable"],
    (say) =>
      withMaterial(sampleOf("design"), {
        ...common(say),
        ...change(say),
        merge: mergeOf(say, { pulls: [say("pulls")] }),
        acceptance_criteria: [say("acceptance")],
        design_review: { skipped: say("reviewSkipped"), rounds: null, findings: [] },
        designs: rowsOf("design", say),
      }),
  ],
  [
    "要求",
    [...COMMON, ...CHANGE, "purpose", "acceptance", "removed", "unchanged", "decide", "recommendation", "reason"],
    (say) =>
      withMaterial(sampleOf("requirement"), {
        ...common(say),
        ...change(say),
        merge: mergeOf(say, {}),
        purpose: say("purpose"),
        acceptance_criteria: [say("acceptance")],
        approved_criteria: ["前の条件", say("removed")],
        unchanged: [say("unchanged")],
        decisions: [{ decide: say("decide"), recommendation: say("recommendation"), reason: say("reason") }],
      }),
  ],
  [
    "リリース",
    [...COMMON, "features", "fixes", "compatibility", "level", "unreleased", "risk", "deploys", "designDetail", "chapter", "designNone", "designUnavailable"],
    (say) =>
      withMaterial(sampleOf("release"), {
        ...common(say),
        merge: mergeOf(say, { risks: [say("risk")], deploys_checked: [say("deploys")] }),
        user_impact: { state: "known", features: [say("features")], fixes: [say("fixes")], compatibility: say("compatibility") },
        level_reason: { state: "known", text: say("level") },
        unreleased: say("unreleased"),
        designs: rowsOf("release", say),
      }),
  ],
];

/** 承認の詳細に出るものを、閉じた Issue と「確認結果」のタブも開いて集める */
async function shown<T>(approval: Approval, read: (host: Element) => T[]): Promise<T[]> {
  const { host } = render(<><DecisionOutline approval={approval} /><Material approval={approval} /></>);
  const issues = [...host.querySelectorAll<HTMLDetailsElement>("details[data-design]")];
  for (const details of issues) details.open = true;
  await until(() => expect(issues.filter((details) => details.children.length === 1)).toEqual([]));
  const first = read(host);
  const checks = [...host.querySelectorAll("button")].some((b) => b.textContent === "確認結果");
  if (!checks) return first;
  click(buttonNamed(host, "確認結果"));
  return [...first, ...read(host)];
}

describe.each(GATES)("%sの承認の、自由な文を出すどの項目でも", (_gate, names, approvalOf) => {
  it.each(["https://docs.example.com/", "http://localhost:5173/", "https://github.com/acme/api/tree/main/"])("%s の URL を押せる", async (base) => {
    const links = await shown(approvalOf((name) => `見る ${base}${name} を`), textsOf);
    expect(names.filter((name) => !links.includes(`${base}${name}`))).toEqual([]);
  });

  it("伏せた印の入った URL は、GitHub の URL だけの行でも押せず、開けない理由が出る", async () => {
    const base = "https://github.com/[redacted]/api/tree/main/";
    const approval = approvalOf((name) => `${base}${name}`);
    expect((await shown(approval, textsOf)).filter((text) => text?.includes("redacted"))).toEqual([]);
    const text = (await shown(approval, (host) => [host.textContent])).join();
    expect(names.filter((name) => !text.includes(`${base}${name}（値を隠したため、このリンクは開けません）`))).toEqual([]);
  });

  it("Pull Request と Issue の参照は、GitHub の Issue へのリンクになる", async () => {
    const hrefs = (host: Element) => [...host.querySelectorAll("a[data-github-ref]")].map((a) => a.getAttribute("href"));
    const numbers = new Map(names.map((name, index) => [name, 1000 + index]));
    const numberOf = (name: string) => numbers.get(name) ?? 999;
    for (const refOf of [(n: number) => `acme/api#${n}`, (n: number) => `https://github.com/acme/api/pull/${n}`]) {
      const links = await shown(approvalOf((name) => `見る ${refOf(numberOf(name))} を`), hrefs);
      expect(names.filter((name) => !links.includes(`https://github.com/acme/api/issues/${numberOf(name)}`))).toEqual([]);
    }
  });
});

describe("含まれる Pull Request の行", () => {
  const linesOf = (line: string) => {
    const approval = withMaterial(sampleOf("design"), { merge: mergeOf(() => "main へ", { pulls: [line] }) });
    return render(<Material approval={approval} />).host;
  };

  it("Pull Request の URL だけの行は、その URL へのリンクになる", () => {
    const url = "https://github.com/acme/api/pull/34";
    expect([...linesOf(url).querySelectorAll("a")].map((a) => a.getAttribute("href"))).toContain(url);
  });

  it("伏せた印の入った Pull Request の URL だけの行は、押せず、開けない理由が出る", () => {
    const url = "https://github.com/[redacted]/api/pull/34";
    const host = linesOf(url);
    expect(textsOf(host)).not.toContain(url);
    expect(host.textContent).toContain(`${url}（値を隠したため、このリンクは開けません）`);
  });
});
