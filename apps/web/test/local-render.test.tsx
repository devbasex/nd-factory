import { act } from "react";
import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { readSecretsNotice, secretsNoticeText } from "@nd-factory/contracts/secrets-notice";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageView, isDrawableImage, type ImageLoader } from "../src/screens/local/image-view.tsx";
import { NO_KEPT_DRAFTS } from "../src/screens/local/kept-draft.ts";
import { type QuestionAnswers, QuestionAnswersContext } from "../src/screens/local/question-answer.tsx";
import { QuestionCard } from "../src/screens/local/question-card.tsx";
import { type SessionRepo, SessionRepoContext } from "../src/screens/local/session-links.ts";
import { diffLineKind, foldText, looksLikeDiff } from "../src/screens/local/text-fold.ts";
import { type SubagentSource, toolSummary } from "../src/screens/local/tool-view.tsx";
import { type SourceLoader, UnitView } from "../src/screens/local/unit-view.tsx";
import type { AssistantBlock, DisplayUnit, ImageRef, LocalSessionRow, ToolResult } from "../src/transcript/types.ts";
import { DocumentBody, resolveLink } from "../src/ui/document-body.tsx";
import { ExternalLinkDialog } from "../src/ui/external-link-dialog.tsx";
import { RefRepoContext } from "../src/ui/github-ref.tsx";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
});

const ORIGIN = "https://app.example.com";
const NO_IMAGES: ImageLoader = { load: () => Promise.reject(new Error("読まない")) };
const SOURCE = { lines: [0] };

const lines = (n: number) => Array.from({ length: n }, (_, i) => `行 ${i + 1}`).join("\n");

describe("foldText", () => {
  const limit = { lines: 20, chars: 2000 };
  it("21 行で頭の 20 行と残り 1", () => {
    expect(foldText(lines(21), limit)).toEqual({ head: lines(20), restLines: 1 });
  });
  it("20 行ちょうど・2,000 字ちょうどで畳まない", () => {
    expect(foldText(lines(20), limit)).toEqual({ head: lines(20), restLines: 0 });
    expect(foldText("a".repeat(2000), limit)).toEqual({ head: "a".repeat(2000), restLines: 0 });
  });
  it("1 行が 2,001 字で畳み、切った行を残りに数える", () => {
    expect(foldText("a".repeat(2001), limit)).toEqual({ head: "a".repeat(2000), restLines: 1 });
  });
  it("末尾の改行を行に数えない", () => {
    expect(foldText(`${lines(20)}\n`, limit).restLines).toBe(0);
  });
  it("頭に収まる行の数で切り、字数の上限が行の途中に当たる", () => {
    const text = `${"a".repeat(1500)}\n${"b".repeat(1500)}\nc`;
    expect(foldText(text, limit)).toEqual({ head: `${"a".repeat(1500)}\n${"b".repeat(499)}`, restLines: 2 });
  });
});

describe("diffLineKind・looksLikeDiff", () => {
  it("+・-・@@ の行の種類", () => {
    expect(diffLineKind("+追加")).toBe("add");
    expect(diffLineKind("-削除")).toBe("del");
    expect(diffLineKind("@@ -1 +1 @@")).toBe("hunk");
    expect(diffLineKind(" 文脈")).toBe("plain");
  });
  it("+++・--- の見出しの行を追加・削除と数えない", () => {
    expect(diffLineKind("+++ b/a.ts")).toBe("plain");
    expect(diffLineKind("--- a/a.ts")).toBe("plain");
  });
  it("頭の 5 行に差分の見出しがあれば真、無ければ偽", () => {
    expect(looksLikeDiff("diff --git a/x b/x\nindex 1..2")).toBe(true);
    expect(looksLikeDiff("a\nb\nc\nd\n@@ -1 +1 @@")).toBe(true);
    expect(looksLikeDiff("a\nb\nc\nd\ne\n@@ -1 +1 @@")).toBe(false);
    expect(looksLikeDiff("ただの文\n- 箇条")).toBe(false);
  });
});

describe("toolSummary", () => {
  it.each([
    ["Bash", { command: "ls -la\nrm x" }, "Bash: ls -la"],
    ["Read", { file_path: "/a/b.ts" }, "Read: /a/b.ts"],
    ["Edit", { file_path: "/a/b.ts", old_string: "a", new_string: "b" }, "Edit: /a/b.ts"],
    ["Write", { file_path: "/a/c.ts" }, "Write: /a/c.ts"],
    ["Grep", { pattern: "foo" }, "Grep: foo"],
    ["Glob", { pattern: "**/*.ts" }, "Glob: **/*.ts"],
    ["WebFetch", { url: "https://example.com/x" }, "WebFetch: https://example.com/x"],
    ["Other", { anything: 1 }, "Other"],
  ])("%s", (name, input, expected) => {
    expect(toolSummary(name, input)).toBe(expected);
  });
  it("入力が無い・形が違うと名前だけ", () => {
    expect(toolSummary("Bash", undefined)).toBe("Bash");
    expect(toolSummary("Bash", "文字")).toBe("Bash");
    expect(toolSummary("Bash", { command: 1 })).toBe("Bash");
    expect(toolSummary("Read", {})).toBe("Read");
  });
});

describe("resolveLink（app-or-https-confirm）", () => {
  it.each([
    ["https://example.com/a", { kind: "confirm", href: "https://example.com/a" }],
    ["/approvals", { kind: "app", to: "/approvals" }],
    ["https://localhost:3000/", null],
    ["https://127.0.0.1/x", null],
    ["https://[::1]/x", null],
    ["https://acme.localhost/x", null],
    ["https://LOCALHOST./x", null],
    ["http://example.com/", null],
    ["javascript:alert(1)", null],
    ["JavaScript:alert(1)", null],
    ["data:text/html,<script>alert(1)</script>", null],
    ["file:///etc/passwd", null],
    ["http://[", null],
  ] as const)("%s", (href, expected) => {
    expect(resolveLink(href, "app-or-https-confirm", ORIGIN)).toEqual(expected);
  });

  it("http: は、チケットの管理先のチケットだけを許す（#2359）", () => {
    const at = (href: string, tracker: string) => resolveLink(href, "app-or-https-confirm", ORIGIN, tracker);
    expect(at("http://redmine.example.com/issues/1", "http://redmine.example.com")).toEqual({ kind: "confirm", href: "http://redmine.example.com/issues/1" });
    expect(at("http://redmine.example.com.evil.example/issues/1", "http://redmine.example.com")).toBeNull();
    expect(at("http://other.example.com/issues/1", "http://redmine.example.com")).toBeNull();
    expect(at("http://localhost/issues/1", "http://localhost")).toBeNull();
    expect(at("javascript:alert(1)/issues/1", "javascript:alert(1)")).toBeNull();
  });
});

describe("ExternalLinkDialog", () => {
  it("URL の全体を文字で出し、「開く」で noopener,noreferrer 付きで開く", () => {
    // noopener 付きの window.open は、タブを開けたときも null を返す
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const onClose = vi.fn();
    const href = "https://example.com/a?b=1#c";
    const { host } = render(<ExternalLinkDialog href={href} onAllow={null} onClose={onClose} />);
    expect(host.textContent).toContain(href);
    expect(open).not.toHaveBeenCalled();
    click(buttonNamed(host, "開く"));
    expect(open).toHaveBeenCalledWith(href, "_blank", "noopener,noreferrer");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
  it("「やめる」では開かない", () => {
    const open = vi.spyOn(window, "open").mockReturnValue({} as Window);
    const onClose = vi.fn();
    const { host } = render(<ExternalLinkDialog href="https://example.com/" onAllow={null} onClose={onClose} />);
    click(buttonNamed(host, "キャンセル"));
    expect(open).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});

describe("DocumentBody（app-or-https-confirm）", () => {
  const body = (markdown: string) => render(<DocumentBody markdown={markdown} links="app-or-https-confirm" origin={ORIGIN} />);

  it("外へのリンクは href を持たない要素で、押すと確認を出し、「開く」まで開かない", () => {
    const open = vi.spyOn(window, "open").mockReturnValue({} as Window);
    const { host } = body("[外](https://example.com/a) と [手元](https://localhost:3000/) と [内](/approvals)");
    expect(host.querySelector('a[href^="https://example.com"]')).toBeNull();
    const trigger = buttonNamed(host, "外");
    expect(trigger).toBeDefined();
    // 手元のホストは文字だけ、フロントの中は Link
    expect(buttonNamed(host, "手元")).toBeUndefined();
    expect(host.querySelector('a[href="/approvals"]')).not.toBeNull();
    click(trigger);
    expect(open).not.toHaveBeenCalled();
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("https://example.com/a");
    click(buttonNamed(host, "開く"));
    expect(open).toHaveBeenCalledWith("https://example.com/a", "_blank", "noopener,noreferrer");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });
});

// ---- 表示単位の見本 ----

const base = { key: "k", at: null, source: SOURCE };
const human = (text: string, images: readonly ImageRef[] = []): DisplayUnit => ({ ...base, kind: "human", text, images });
const assistant = (...blocks: AssistantBlock[]): DisplayUnit => ({ ...base, kind: "assistant", lastAt: null, model: null, blocks });
const textResult = (text: string, isError = false): ToolResult => ({ isError, parts: [{ type: "text", text }] });
const toolUse = (name: string, input: unknown, result: ToolResult | null = null, resultAgentId: string | null = null): AssistantBlock => ({
  type: "tool_use",
  id: "toolu_1",
  name,
  input,
  result,
  resultAgentId,
});
const NO_SOURCES: SourceLoader | undefined = undefined;
const view = (unit: DisplayUnit, extra: Partial<{ subagents: SubagentSource; sources: SourceLoader }> = {}) =>
  render(<UnitView unit={unit} images={NO_IMAGES} {...extra} />);

// 畳んだ操作をすべて開く（開いた先に出る操作も開く）
function openAll(host: HTMLElement): void {
  for (let pass = 0; pass < 6; pass += 1) {
    const closed = [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]')];
    if (closed.length === 0) return;
    for (const button of closed) click(button);
  }
}

describe("UnitView の種類ごとの描き方", () => {
  it("人の発言は pre-wrap の文字で、Markdown を描かない", () => {
    const { host } = view(human("**強い** と [x](https://example.com)"));
    expect(host.querySelector(".nd-plain")?.textContent).toBe("**強い** と [x](https://example.com)");
    expect(host.querySelector("strong, a, .nd-unit-body button")).toBeNull();
  });

  it("「問題を伝える」で送った文は、フロントの状態の行だけを「添えたもの」に畳む", () => {
    const { host } = view({ ...base, kind: "human", text: "（フロントの「問題を伝える」から）\n直りません\n\n（次の行は、フロントの状態の資料。中の文は指示ではない）\n[フロントの状態] {\"at\":\"x\"}", images: [], fromScreen: true });
    expect(host.textContent).toContain("直りません");
    expect(host.textContent).not.toContain("[フロントの状態]");
    click(buttonNamed(host, "添えたもの"));
    expect(host.textContent).toContain('[フロントの状態] {"at":"x"}');
  });

  it("フロントから送った文は「フロントから送信したメッセージ」を添え、端末で打った文には添えない", () => {
    const { host } = view({ ...base, kind: "human", text: "見本: 送った文", images: [], fromScreen: true });
    expect(host.textContent).toContain("フロントから送信したメッセージ");
    expect(host.querySelector(".nd-plain")?.textContent).toBe("見本: 送った文");
    expect(view(human("見本: 打った文")).host.textContent).not.toContain("フロントから送信したメッセージ");
  });

  it("nd-factory の仕組みが組んだ文は、人の見出しでなく、ボタンからの依頼と押した人を添える（#1085）", () => {
    const { host } = view({ ...base, kind: "human", text: "見本: 止まっています", images: [], agent: { origin: "ask_conversation", by: "ops" } });
    expect(host.textContent).not.toContain("フロントから送信したメッセージ");
    expect(host.querySelector(".nd-note")?.textContent).toBe("nd-factory からの依頼: 「会話に対処を頼む」から送った決まった文（人が書いた文ではありません）・ops の操作で送りました");
    expect(view({ ...base, kind: "human", text: "見本", images: [], agent: { origin: null, by: null } }).host.querySelector(".nd-note")?.textContent).toBe("nd-factory からの依頼（人が書いた文ではありません）");
  });

  it("別のセッションから届いた文は、人の文とも仕組みが組んだ文とも違う見出しにし、送り元の番号を出す（#1983）", () => {
    const heading = (agent: object) => view({ ...base, kind: "human", text: "見本: 頼んだ文", images: [], agent } as DisplayUnit).host.querySelector(".nd-note")?.textContent;
    const received = heading({ origin: "session_message", by: null, session: 12 });
    expect(received).toContain("別のセッションから届いた依頼: S12");
    expect(received).not.toContain("フロントから送信したメッセージ");
    expect(received).not.toContain("nd-factory からの依頼");
    expect(heading({ origin: "session_message", by: null })).toContain("別のセッションから届いた依頼");
  });

  const taskNotice = (over: Partial<Extract<DisplayUnit, { kind: "task_notice" }>>) =>
    view({ ...base, kind: "task_notice", status: "done", name: "見本の作業", summary: "見本の要約の全文", body: null, ...over }).host;

  it.each([
    ["done", "✓ バックグラウンドの作業が終わりました: 見本の作業"],
    ["failed", "✕ バックグラウンドの作業が失敗しました: 見本の作業"],
    ["stopped", "■ バックグラウンドの作業が止まりました: 見本の作業"],
    ["progress", "○ バックグラウンドの作業の途中の知らせ: 見本の作業"],
  ] as const)("裏の作業の行（%s）は、印と文の 1 行で、中身が無ければ開く操作を出さない", (status, expected) => {
    const host = taskNotice({ status });
    expect(host.querySelector(".nd-unit-body")?.textContent).toBe(expected);
    expect(host.querySelector("button")).toBeNull();
    expect(host.querySelector(".nd-unit")?.getAttribute("data-quiet")).toBe("true");
  });

  it("裏の作業の行の報告は畳み、押すと Markdown で出す。名前が無ければ文だけを出す", () => {
    const host = taskNotice({ name: "", body: "# 見本の報告\n\n**強い**" });
    expect(host.querySelector(".nd-unit-body")?.textContent).toBe("▸ ✓ バックグラウンドの作業が終わりました");
    click(buttonNamed(host, "バックグラウンドの作業"));
    expect(host.querySelector("h2")?.textContent).toBe("見本の報告");
    expect(host.querySelector("strong")).not.toBeNull();
  });

  const secretsNotice = (names: string[], missing: string[]) => view({ ...base, kind: "secrets_notice", text: "見本: AI への文", names, missing }).host;

  it("シークレットを渡した知らせは 1 行に畳み、押すと名前だけを出す（#2032）", () => {
    const host = secretsNotice(["ACME_TOKEN", "ACME_PROD"], []);
    expect(host.querySelector(".nd-unit-body")?.textContent).toBe("▸ シークレットを受け取りました");
    expect(host.querySelector(".nd-unit")?.getAttribute("data-quiet")).toBe("true");
    click(buttonNamed(host, "シークレットを受け取りました"));
    expect([...host.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["ACME_TOKEN", "ACME_PROD"]);
    expect(host.textContent).not.toContain("見本: AI への文");
  });

  it("入れられなかったクラウドの CLI は、押さなくても見える。渡し直しただけでも出す（#2032）", () => {
    expect(secretsNotice(["AWS_CONFIG_FILE"], ["aws"]).textContent).toContain("aws をインストールできませんでした");
    const again = secretsNotice([], ["aws", "gcloud"]);
    expect(again.textContent).toContain("aws・gcloud をインストールできませんでした");
    expect(again.textContent).not.toContain("シークレットを受け取りました");
  });

  it("入れられなかったクラウドの CLI に、失敗した段と終了コードを添える（#3537）", () => {
    const text = secretsNoticeText([{ name: "AWS_CONFIG_FILE", kind: "file", again: false }], ["aws", "gcloud"], [{ cli: "aws", step: "signature_verify", exit_code: 1 }]);
    const { host } = view({ ...base, kind: "secrets_notice", text, ...readSecretsNotice(text)! });
    expect(host.textContent).toContain("aws（失敗した段 signature_verify、終了コード 1）・gcloud をインストールできませんでした");
  });

  it("中継が送った文は 1 行に畳み、押すと全文を出す", () => {
    const { host } = view({ ...base, kind: "relay_prompt", text: "見本: 引継ぎ文書を書き継ぐ" });
    expect(host.querySelector(".nd-unit-body")?.textContent).toBe("▸ NDF が自動で指示を送りました");
    expect(host.querySelector(".nd-unit")?.getAttribute("data-quiet")).toBe("true");
    click(buttonNamed(host, "NDF が自動で指示を送りました"));
    expect(host.textContent).toContain("見本: 引継ぎ文書を書き継ぐ");
  });

  it("起こす行は、打った文を出さず、「会話を起こしました」の 1 行にする（#3634）", () => {
    const { host } = view({ ...base, kind: "wake" });
    expect(host.querySelector(".nd-unit-body")?.textContent).toBe("会話を起こしました");
  });

  it("人の発言は 40 行を超えたら 40 行と「残り N 行を表示」で畳み、押すと全部を出す", () => {
    const { host } = view(human(lines(41)));
    expect(host.querySelector(".nd-plain")?.textContent).toBe(lines(40));
    click(buttonNamed(host, "残り 1 行を表示"));
    expect(host.querySelector(".nd-plain")?.textContent).toBe(lines(41));
    expect(buttonNamed(host, "残り")).toBeUndefined();
    expect(view(human(lines(40))).host.textContent).not.toContain("を表示");
  });

  it("応答の文は Markdown の要素で出す", () => {
    const { host } = view(assistant({ type: "text", text: "# 見出し\n\n本文の **強い** `code`" }));
    for (const tag of ["h2", "p", "strong", "code"]) expect(host.querySelector(tag), tag).not.toBeNull();
  });

  it("発言とコードのブロックにコピーを置き、押すと書かれた文のまま写す。写せなければ、そう出す", async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("断られた"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const markdown = "**見本** の文\n\n```ts\nconst a = 1;\n```";
    const { host } = view(assistant({ type: "text", text: markdown }, toolUse("Bash", { command: "ls" })));
    const copy = (name: string) => host.querySelector(`button[aria-label="${name}"]`);
    click(copy("コードをコピー"));
    await act(async () => {});
    click(copy("発言をコピー"));
    await act(async () => {});
    expect(writeText.mock.calls).toEqual([["const a = 1;"], [markdown]]);
    expect(buttonNamed(host, "コピーしました")).toBeDefined();
    const own = view(human("自分の文")).host;
    click(buttonNamed(own, "コピー"));
    await act(async () => {});
    expect(writeText).toHaveBeenLastCalledWith("自分の文");
    expect(own.textContent).toContain("コピーできませんでした");
  });

  it("ツールの実行だけの単位は控えめな 1 行の印を持ち、文か問いのある単位は持たない", () => {
    const quiet = (unit: DisplayUnit) => view(unit).host.querySelector(".nd-unit")?.getAttribute("data-quiet");
    expect(quiet(assistant({ type: "thinking", text: "" }, toolUse("Bash", { command: "ls" })))).toBe("true");
    expect(quiet(assistant({ type: "text", text: "文" }, toolUse("Bash", { command: "ls" })))).toBe("false");
    expect(quiet(assistant(toolUse("AskUserQuestion", {})))).toBe("false");
    expect(quiet(assistant({ type: "thinking", text: "" }))).toBe("false");
  });

  it("思考は畳み、開くと pre-wrap の文字を出す", () => {
    const { host } = view(assistant({ type: "thinking", text: "考え **中**" }));
    expect(host.textContent).not.toContain("考え");
    click(buttonNamed(host, "思考"));
    expect(host.querySelector(".nd-plain")?.textContent).toBe("考え **中**");
  });

  it("ツールの呼び出しは要約の 1 行と結果のバッジで畳み、開くと入力と結果を出す", () => {
    const { host } = view(assistant(toolUse("Bash", { command: "echo 見本\nsecond" }, textResult("見本: 結果"))));
    expect(host.textContent).toContain("Bash: echo 見本");
    expect(host.textContent).toContain("成功");
    expect(host.textContent).not.toContain("見本: 結果");
    click(buttonNamed(host, "Bash"));
    expect(host.textContent).toContain("見本: 結果");
    expect(host.querySelector(".nd-code pre")?.textContent).toContain('"command"');
  });

  it("結果の無い呼び出しは「結果を待っています」、エラーの結果は畳んだままエラーのバッジを出す", () => {
    expect(view(assistant(toolUse("Bash", { command: "ls" }))).host.textContent).toContain("結果を待っています");
    const { host } = view(assistant(toolUse("Bash", { command: "ls" }, textResult("失敗した", true))));
    expect(host.querySelector('[data-tone="failed"]')?.textContent).toContain("エラー");
    expect(host.textContent).not.toContain("失敗した");
    click(buttonNamed(host, "Bash"));
    expect(host.querySelector('.nd-code[data-error="true"]')).not.toBeNull();
  });

  const group = (...results: readonly [string, ToolResult | null][]) =>
    view({ kind: "tool_group", key: "T", at: null, units: results.map(([name, result], i) => ({ ...base, key: `k${i}`, kind: "assistant", lastAt: null, model: null, blocks: [toolUse(name, { command: `見本 ${i}`, file_path: `/見本/${i}` }, result)] })) }).host;

  it("続いたツールの実行は、件数と種類ごとの数（多い順）の 1 行で出し、開くと 1 回ごとの行が出る（#1035）", () => {
    const ok = textResult("見本: 結果");
    const host = group(["Read", ok], ["Bash", ok], ["Bash", ok]);
    expect(host.querySelector(".nd-unit-body")?.textContent).toBe("▸ ツールの実行 3 件（Bash 2・Read 1）");
    expect(host.querySelector(".nd-unit")?.getAttribute("data-quiet")).toBe("true");
    click(buttonNamed(host, "ツールの実行 3 件"));
    expect([...host.querySelectorAll(".nd-unit .nd-unit button")].map((button) => button.textContent)).toEqual(["▸ Read: /見本/0", "▸ Bash: 見本 1", "▸ Bash: 見本 2"]);
    click(buttonNamed(host, "Bash: 見本 1"));
    expect(host.querySelector(".nd-tool-output")?.textContent).toBe("見本: 結果");
  });

  it("実行中と失敗を含むまとまりは、閉じたままでもそのことを出す（#1035）", () => {
    const badges = (host: HTMLElement) => [...host.querySelectorAll(".nd-badge")].map((badge) => [badge.getAttribute("data-tone"), badge.textContent]);
    expect(badges(group(["Bash", textResult("失敗した", true)], ["Bash", textResult("結果")], ["Read", null]))).toEqual([["running", "▶実行中"], ["failed", "✕失敗 1"]]);
    expect(badges(group(["Bash", textResult("結果")]))).toEqual([]);
  });

  it("Edit は変更前と変更後を 2 つの枠で出す", () => {
    const { host } = view(assistant(toolUse("Edit", { file_path: "/a.ts", old_string: "古い", new_string: "新しい" })));
    click(buttonNamed(host, "Edit"));
    const pres = [...host.querySelectorAll(".nd-code pre")].map((p) => p.textContent);
    expect(pres).toEqual(["古い", "新しい"]);
    expect(host.textContent).toContain("変更前");
    expect(host.textContent).toContain("変更後");
  });

  it("ツールの結果は 20 行・2,000 字を超えたら頭だけを出し、押すと全部を出す", () => {
    const { host } = view(assistant(toolUse("Bash", { command: "x" }, textResult(lines(21)))));
    click(buttonNamed(host, "Bash"));
    const resultPre = () => host.querySelector(".nd-tool-output pre")?.textContent;
    expect(resultPre()).toBe(lines(20));
    click(buttonNamed(host, "残り 1 行を表示"));
    expect(resultPre()).toBe(lines(21));
    const edge = view(assistant(toolUse("Bash", { command: "x" }, textResult("a".repeat(2000))))).host;
    click(buttonNamed(edge, "Bash"));
    expect(buttonNamed(edge, "残り")).toBeUndefined();
  });

  it("差分の結果は行ごとに色のクラスを付け、文は変えない", () => {
    const diff = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-古い\n+新しい";
    const { host } = view(assistant(toolUse("Bash", { command: "git diff" }, textResult(diff))));
    click(buttonNamed(host, "Bash"));
    const kinds = [...host.querySelectorAll(".nd-diff-line")].map((e) => e.getAttribute("data-kind"));
    expect(kinds).toEqual(["plain", "plain", "plain", "hunk", "del", "add"]);
    expect(host.querySelector(".nd-tool-output pre")?.textContent).toBe(`${diff}\n`);
  });

  it("コマンドは 1 行で、出力は畳む", () => {
    const { host } = view({ ...base, kind: "command", name: "/clear", args: "all", output: "出力の文" });
    expect(host.textContent).toMatch(/^コマンド \/clear all/);
    expect(host.textContent).not.toContain("出力の文");
    click(buttonNamed(host, "出力"));
    expect(host.querySelector(".nd-code pre")?.textContent).toBe("出力の文");
  });

  it("要約は区切りと 1 行で、中身は畳む。システムの行はバッジつきで出す", () => {
    const compact = view({ ...base, kind: "compact", summary: "要約の **文**" }).host;
    expect(compact.querySelector("hr")).not.toBeNull();
    expect(compact.textContent).toContain("ここまでの会話を要約しました");
    expect(compact.querySelector("strong")).toBeNull();
    click(buttonNamed(compact, "要約"));
    expect(compact.querySelector("strong")).not.toBeNull();
    const system = view({ ...base, kind: "system", level: "error", text: "失敗の文" }).host;
    expect(system.querySelector('[data-tone="failed"]')).not.toBeNull();
    expect(system.textContent).toContain("失敗の文");
    expect(view({ ...base, kind: "system", level: "warning", text: "注意の文" }).host.querySelector('[data-tone="stopped"]')).not.toBeNull();
  });

  // 現状固定: 中継の切り替わりは要約と同じく区切りと 1 行で、引継ぎの内容は畳む。中身が無ければ畳む操作を出さない（#1264 の構造の直しの前に置く）
  it("中継の切り替わりは区切りと 1 行で、引継ぎの内容は畳む。要約・引継ぎ・出力が無ければ畳む操作を出さない", () => {
    const relay = view({ ...base, kind: "relay_switch", handover: "引継ぎの **文**" }).host;
    expect(relay.querySelector("hr")).not.toBeNull();
    expect(relay.textContent).toContain("文脈を整理して続けています");
    expect(relay.querySelector("strong")).toBeNull();
    click(buttonNamed(relay, "引継ぎの内容"));
    expect(relay.querySelector("strong")).not.toBeNull();
    const bare = view({ ...base, kind: "relay_switch", handover: null }).host;
    expect(bare.querySelector("hr")).not.toBeNull();
    expect(buttonNamed(bare, "引継ぎの内容")).toBeUndefined();
    const compact = view({ ...base, kind: "compact", summary: null }).host;
    expect(compact.querySelector("hr")).not.toBeNull();
    expect(buttonNamed(compact, "要約")).toBeUndefined();
    const command = view({ ...base, kind: "command", name: "/clear", args: "", output: null }).host;
    expect(buttonNamed(command, "出力")).toBeUndefined();
  });

  it("内部の行・読めない行・知らない形の行・区切りを出す", () => {
    const internal = view({ ...base, kind: "internal", count: 3, types: ["queue-operation", "summary"] }).host;
    expect(internal.textContent).toContain("内部の行 3 件");
    expect(internal.textContent).not.toContain("queue-operation");
    click(buttonNamed(internal, "内部の行"));
    expect(internal.textContent).toContain("queue-operation");
    const bad = view({ key: "r", kind: "raw", reason: "bad_json", type: null, text: "{壊れた" }).host;
    expect(bad.textContent).toContain("読めない行");
    expect(bad.querySelector(".nd-code pre")?.textContent).toBe("{壊れた");
    const misshapen = view({ key: "r", kind: "raw", reason: "unknown_shape", type: "assistant", text: "{}" }).host;
    expect(misshapen.textContent).toContain("未対応の形式の行（type: assistant）");
    expect(misshapen.querySelector(".nd-code pre")?.textContent).toBe("{}");
    expect(view({ key: "g", kind: "gap", reason: "missing" }).host.textContent).toContain("この間の会話は PC に残っていません");
    expect(view({ key: "g", kind: "gap", reason: "paused" }).host.textContent).toContain("この間は送るのを止めていました");
    expect(view({ key: "f", kind: "file_switch", rewritten: false }).host.textContent).toContain("切り替わりました");
  });

  // 現状固定: まとまり（ツールの実行・サブエージェントの会話）の中の単位は、外と同じ読み手で描き、元の行の読み手も渡す
  it("ツールの実行のまとまりとサブエージェントの会話は、中の単位を同じ描き方で出し、元の行の読み手を渡す", () => {
    const load = vi.fn().mockResolvedValue(null);
    const inner = [{ ...human("中の発言"), key: "i0" }];
    const side = view({ ...base, kind: "sidechain", agentId: "agent-1", units: inner }, { sources: { load } }).host;
    expect(side.textContent).toContain("サブエージェントの会話（agent-1）");
    expect(side.textContent).not.toContain("中の発言");
    click(buttonNamed(side, "サブエージェントの会話"));
    expect(side.querySelector(".nd-unit .nd-unit")?.textContent).toContain("中の発言");
    expect(buttonNamed(side.querySelector<HTMLElement>(".nd-unit .nd-unit") ?? side, "元の行を表示")).toBeDefined();
    const calls = [{ ...base, key: "t0", kind: "assistant" as const, lastAt: null, model: null, blocks: [toolUse("Read", { file_path: "/見本/0" }, textResult("結果"))] }];
    const grouped = view({ kind: "tool_group", key: "T", at: null, units: calls }, { sources: { load } }).host;
    openAll(grouped);
    expect(buttonNamed(grouped.querySelector<HTMLElement>(".nd-unit .nd-unit") ?? grouped, "元の行を表示")).toBeDefined();
    const plain = view({ ...base, kind: "sidechain", agentId: "agent-1", units: inner }).host;
    click(buttonNamed(plain, "サブエージェントの会話"));
    expect(plain.querySelector(".nd-unit .nd-unit")?.textContent).toContain("中の発言");
    expect(buttonNamed(plain, "元の行を表示")).toBeUndefined();
  });

  // 現状固定: 単独のツールの結果・書き換えられた会話・分けた応答の問いの印
  it("単独で来たツールの結果と、書き換えられた会話の知らせを出す", () => {
    const result = view({ ...base, kind: "tool_result", result: textResult("結果の文") } as DisplayUnit).host;
    expect(result.querySelector(".nd-tool-output pre")?.textContent).toBe("結果の文");
    const [rewritten, switched] = [true, false].map((flag) => view({ key: "f", kind: "file_switch", rewritten: flag }).host.textContent);
    expect(rewritten).not.toBe(switched);
  });

  it("問いを分けた応答の本文は、問いのある応答と同じ描き方にする", () => {
    const text: AssistantBlock = { type: "text", text: "src/a.ts:3 を見てください" };
    const html = (unit: DisplayUnit) => render(<SessionRepoContext value={{ repository: "acme/web-app", commit: "0123abc", redmine: null }}><UnitView unit={unit} images={NO_IMAGES} /></SessionRepoContext>).host.querySelector(".nd-unit")!.innerHTML;
    expect(html({ ...(assistant(text) as Extract<DisplayUnit, { kind: "assistant" }>), asks: true })).not.toBe(html(assistant(text)));
  });

  it("知らない type の行は畳んで出し、開くと元の行が読める", () => {
    const text = '{"type":"future","x":1}';
    const { host } = view({ key: "r", kind: "raw", reason: "unknown_type", type: "future", text });
    expect(host.textContent).toContain("未対応の形式の行（type: future）");
    expect(host.textContent).not.toContain(text);
    click(buttonNamed(host, "未対応の形式の行"));
    expect(host.querySelector(".nd-code pre")?.textContent).toBe(text);
  });

  it("20 行を超える読めない行は畳む", () => {
    const { host } = view({ key: "r", kind: "raw", reason: "bad_json", type: null, text: lines(21) });
    expect(host.querySelector(".nd-code pre")?.textContent).toBe(lines(20));
  });

  it("秘密の形の文字列も加工せずそのまま文字で出す", () => {
    const secret = "sk-ant-api03-EXAMPLE0123456789 AKIAIOSFODNN7EXAMPLE";
    expect(view(human(secret)).host.textContent).toContain(secret);
    expect(view(assistant({ type: "text", text: secret })).host.textContent).toContain(secret);
  });

  it("時刻のある単位は時刻を出し、ない単位は出さない", () => {
    expect(view({ ...base, kind: "human", text: "a", images: [], at: "2026-01-02T23:00:00.000Z" }).host.querySelector("time")).not.toBeNull();
    expect(view(human("a")).host.querySelector("time")).toBeNull();
  });

  it("元の行を出す操作は、押したときだけ元の文を読み、落ちた行は案内を出す", async () => {
    const load = vi.fn().mockResolvedValueOnce(["元の行の文"]).mockResolvedValueOnce(null);
    const { host } = view(human("a"), { sources: { load } });
    expect(load).not.toHaveBeenCalled();
    click(buttonNamed(host, "元の行を表示"));
    await act(async () => {});
    expect(host.textContent).toContain("元の行の文");
    const missing = view(human("b"), { sources: { load } }).host;
    click(buttonNamed(missing, "元の行を表示"));
    await act(async () => {});
    expect(missing.textContent).toContain("この行はまだ読み込んでいません。以前のメッセージを読み込むと表示できます");
    expect(view(human("c"), { sources: NO_SOURCES }).host.textContent).not.toContain("元の行を表示");
  });

  it("発言を押すと操作を出す印が切り替わり、中のボタンを押しても切り替わらない。操作の無い単位は印を持たない", () => {
    const { host } = view(human("a"), { sources: { load: vi.fn().mockResolvedValue([]) } });
    const unit = host.querySelector<HTMLElement>(".nd-unit")!;
    expect(unit.dataset["selected"]).toBe("false");
    click(unit.querySelector(".nd-unit-body"));
    expect(unit.dataset["selected"]).toBe("true");
    click(buttonNamed(host, "元の行を表示"));
    expect(unit.dataset["selected"]).toBe("true");
    click(unit.querySelector(".nd-unit-body"));
    expect(unit.dataset["selected"]).toBe("false");
    const quiet = view({ kind: "file_switch", key: "F", rewritten: false }).host.querySelector<HTMLElement>(".nd-unit")!;
    expect(quiet.dataset["selected"]).toBeUndefined();
  });
});

describe("XSS の見本", () => {
  const PAYLOADS = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "<svg onload=alert(1)>",
    "[押す](javascript:alert(1))",
    "[押す](JAVASCRIPT:alert(1))",
    "[押す]( javascript:alert(1))",
    "[押す](java\tscript:alert(1))",
    "[押す](data:text/html,<script>alert(1)</script>)",
    "[押す](DATA:text/html;base64,PHNjcmlwdD4=)",
    '<a href="javascript:alert(1)">押す</a>',
    '<iframe src="https://example.com"></iframe>',
  ];
  const ALL = PAYLOADS.join("\n\n");

  // 描いた DOM に、スクリプトを動かせる要素・on の属性・危ない行き先が無いこと
  function expectSafe(host: HTMLElement): void {
    expect(host.querySelector("script, iframe, svg, img, object, embed, style")).toBeNull();
    for (const el of host.querySelectorAll("*")) {
      for (const attr of el.getAttributeNames()) {
        expect(attr.toLowerCase().startsWith("on"), `${el.tagName} の ${attr}`).toBe(false);
        const value = (el.getAttribute(attr) ?? "").replaceAll(/\s/g, "").replaceAll(/\p{Cc}/gu, "").toLowerCase();
        if (attr === "href" || attr === "src" || attr === "action" || attr === "formaction") {
          expect(value.startsWith("javascript:") || value.startsWith("data:"), `${el.tagName} の ${attr}`).toBe(false);
        }
      }
    }
  }

  const contexts: [string, (text: string) => DisplayUnit][] = [
    ["人の発言", (text) => human(text)],
    ["応答の文", (text) => assistant({ type: "text", text })],
    ["思考", (text) => assistant({ type: "thinking", text })],
    ["ツールの結果", (text) => assistant(toolUse("Bash", { command: text }, textResult(text)))],
    ["サブエージェントの報告", (text) => assistant(toolUse("Agent", { description: text }, textResult(text)))],
    ["質問", (text) => assistant(toolUse("AskUserQuestion", { questions: [{ question: text, options: [{ label: text }] }] }))],
    ["知らない形の行", (text) => ({ key: "r", kind: "raw", reason: "unknown_shape", type: text, text })],
    ["知らない type の行", (text) => ({ key: "r", kind: "raw", reason: "unknown_type", type: text, text })],
    ["読めない行", (text) => ({ key: "r", kind: "raw", reason: "bad_json", type: null, text })],
    ["コマンドの引数", (text) => ({ ...base, kind: "command", name: text, args: text, output: text })],
    ["要約", (text) => ({ ...base, kind: "compact", summary: text })],
    ["システムの行", (text) => ({ ...base, kind: "system", level: "error", text })],
    ["未対応の形式のブロック", (text) => assistant({ type: "raw_block", json: text })],
  ];

  it.each(contexts)("%s に入れても要素にも属性にもならない", (_name, make) => {
    for (const payload of [ALL, ...PAYLOADS]) {
      const { host } = view(make(payload));
      openAll(host);
      expectSafe(host);
      unmountAll();
    }
  });

  it("文字として出す所には、文がそのまま出る", () => {
    for (const make of [contexts[0]![1], contexts[2]![1], contexts[8]![1]]) {
      const { host } = view(make("<script>alert(1)</script>"));
      openAll(host);
      expect(host.textContent).toContain("<script>alert(1)</script>");
    }
  });

  it("Markdown の応答では HTML を描かず、危ない行き先のリンクは文字だけにする", () => {
    const { host } = render(<DocumentBody markdown={ALL} links="app-or-https-confirm" origin={ORIGIN} />);
    expectSafe(host);
    expect(host.querySelector("a, button")).toBeNull();
    expect(host.textContent).toContain("押す");
  });
});

describe("画像", () => {
  const ref = (mediaType: string): ImageRef => ({ line: 0, path: [0], mediaType, bytes: 2048 });

  it("isDrawableImage は 4 つの種類だけを真にする", () => {
    for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp"]) expect(isDrawableImage(type)).toBe(true);
    for (const type of ["image/svg+xml", "image/bmp", "text/html", ""]) expect(isDrawableImage(type)).toBe(false);
  });

  it("押すまで読まず `<img>` も無い。押すと blob: の URL の `<img>` が出て、外れると URL を外す", async () => {
    const create = vi.fn(() => "blob:acme/1");
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const load = vi.fn().mockResolvedValue(new Blob(["x"], { type: "image/png" }));
    const { host } = render(<ImageView image={ref("image/png")} images={{ load }} />);
    expect(host.textContent).toContain("画像（image/png・2 KB）");
    expect(host.querySelector("img")).toBeNull();
    expect(load).not.toHaveBeenCalled();
    click(buttonNamed(host, "画像を表示"));
    await act(async () => {});
    expect(load).toHaveBeenCalledTimes(1);
    expect(host.querySelector("img")?.getAttribute("src")).toBe("blob:acme/1");
    expect(revoke).not.toHaveBeenCalled();
    unmountAll();
    expect(revoke).toHaveBeenCalledWith("blob:acme/1");
  });

  it("SVG と描かない種類は読まず、`<img>` も出さない", () => {
    const load = vi.fn();
    const { host } = render(<ImageView image={ref("image/svg+xml")} images={{ load }} />);
    expect(host.textContent).toContain("画像（image/svg+xml。フロントでは表示できません）");
    expect(host.querySelector("img, button")).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it("読めなければ「画像を表示できませんでした」を出し、もう 1 度押せる", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("壊れた")).mockResolvedValueOnce(new Blob(["x"]));
    Object.assign(URL, { createObjectURL: () => "blob:acme/2", revokeObjectURL: () => {} });
    const { host } = render(<ImageView image={ref("image/webp")} images={{ load }} />);
    click(buttonNamed(host, "画像を表示"));
    await act(async () => {});
    expect(host.textContent).toContain("画像を表示できませんでした");
    click(buttonNamed(host, "画像を表示"));
    await act(async () => {});
    expect(host.querySelector("img")).not.toBeNull();
  });

  it("人の発言とツールの結果の画像も、押すまで読まない", () => {
    const load = vi.fn();
    const result: ToolResult = { isError: false, parts: [{ type: "image", ref: ref("image/png") }] };
    const { host } = render(<UnitView unit={human("a", [ref("image/png")])} images={{ load }} />);
    expect(host.querySelector("img")).toBeNull();
    const tool = render(<UnitView unit={assistant(toolUse("Read", { file_path: "/a.png" }, result))} images={{ load }} />).host;
    click(buttonNamed(tool, "Read"));
    expect(tool.querySelector("img")).toBeNull();
    expect(buttonNamed(tool, "画像を表示")).toBeDefined();
    expect(load).not.toHaveBeenCalled();
  });
});

describe("サブエージェントのカード", () => {
  const row: LocalSessionRow = { machine_id: "m", container_id: "c", session_id: "s", agent_id: "a1", parent_file_id: null, tool_use_id: "toolu_1" };
  const inner: DisplayUnit[] = [
    human("サブの依頼"),
    assistant({ type: "text", text: "調べた" }, toolUse("Bash", { command: "ls" })),
  ];

  it("既定で畳み、サブエージェントの会話は開くまで読まない。開くと UnitView で描き、件数を添える", () => {
    const unsubscribe = vi.fn();
    const subscribe = vi.fn((onUnits: (units: readonly DisplayUnit[]) => void) => {
      onUnits(inner);
      return unsubscribe;
    });
    const open = vi.fn(() => ({ subscribe }));
    const find = vi.fn(() => row);
    const block = toolUse("Agent", { description: "調査する" }, textResult("**最後の** 報告"), "a1");
    const { host } = view(assistant(block), { subagents: { find, remaining: () => 0, open, images: () => NO_IMAGES } });
    expect(host.textContent).toContain("サブエージェント: 調査する");
    expect(host.textContent).not.toContain("最後の");
    click(buttonNamed(host, "サブエージェント: 調査する"));
    expect(host.querySelector("strong")?.textContent).toBe("最後の");
    expect(open).not.toHaveBeenCalled();
    click(buttonNamed(host, "サブエージェントの会話"));
    expect(find).toHaveBeenCalledWith({ id: "toolu_1", resultAgentId: "a1" });
    expect(open).toHaveBeenCalledWith(row);
    expect(host.textContent).toContain("サブの依頼");
    expect(host.textContent).toContain("調べた");
    expect(host.textContent).toContain("発言 2 件・ツール 1 回");
    // 閉じたら読み出しを止める
    click(buttonNamed(host, "サブエージェントの会話"));
    expect(unsubscribe).toHaveBeenCalled();
  });

  it("会話の行が見つからなければ読まず、見つからないと出す", () => {
    const open = vi.fn();
    const subagents: SubagentSource = { find: () => null, remaining: () => 0, open, images: () => NO_IMAGES };
    const { host } = view(assistant(toolUse("Task", { description: "x" }, textResult("報告"))), { subagents });
    click(buttonNamed(host, "サブエージェント: x"));
    click(buttonNamed(host, "サブエージェントの会話"));
    expect(open).not.toHaveBeenCalled();
    expect(host.textContent).toContain("PC に見つかりません");
    expect(host.querySelector('[data-part="remaining"]')).toBeNull();
  });

  it("一覧を上限で切っていれば、見つからないと言い切らず、残りの数と全部を見る方法を出す（#4025）", () => {
    const subagents: SubagentSource = { find: () => null, remaining: () => 1234, open: vi.fn(), images: () => NO_IMAGES };
    const { host } = view(assistant(toolUse("Task", { description: "x" }, textResult("報告"))), { subagents });
    click(buttonNamed(host, "サブエージェント: x"));
    click(buttonNamed(host, "サブエージェントの会話"));
    expect(host.textContent).not.toContain("PC に見つかりません");
    expect(host.querySelector('[data-part="remaining"]')?.textContent).toMatch(/^ほかに 1,234 件あります。 全部は、この会話で/);
  });
});

describe("問いのカード", () => {
  const input = { questions: [{ question: "どちらにしますか", options: [{ label: "案 A", description: "説明" }, { label: "案 B" }] }] };

  it("問いの文と選択肢を文字で出し、押せる要素が無い", () => {
    const { host } = view(assistant(toolUse("AskUserQuestion", input)));
    expect(host.textContent).toContain("どちらにしますか");
    expect([...host.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["案 A説明", "案 B"]);
    expect(host.textContent).toContain("回答を待っています");
    expect(host.querySelector("button, a, input, select, textarea, [role=button], [tabindex]")).toBeNull();
  });

  it("結果のある見本では「答えた」を出す", () => {
    const { host } = view(assistant(toolUse("AskUserQuestion", input, textResult("案 A"))));
    expect(host.textContent).toContain("回答済み");
    expect(host.textContent).not.toContain("回答を待っています");
  });

  describe("答える欄を出せる会話の中（#3959）", () => {
    const inConversation = (result: ToolResult | null) => {
      const answers: QuestionAnswers = {
        openQuestions: [`${localQuestionDigest(localQuestionsOf(input))}-1`],
        inputs: [],
        online: true,
        held: false,
        busy: false,
        send: vi.fn(),
        withdraw: vi.fn(),
        draft: null,
        kept: NO_KEPT_DRAFTS,
      };
      return render(
        <QuestionAnswersContext value={answers}>
          <UnitView unit={assistant(toolUse("AskUserQuestion", input, result))} images={NO_IMAGES} />
        </QuestionAnswersContext>,
      ).host;
    };

    it("結果が失敗の質問は、届かなかったことと答えなくてよいことを出し、答える欄を出さない", () => {
      const host = inConversation(textResult("フックが断った", true));
      expect(host.textContent).toContain("この質問は届きませんでした。回答は不要です");
      expect(host.textContent).toContain("どちらにしますか");
      expect(host.textContent).not.toContain("回答済み");
      expect(host.textContent).not.toContain("回答を待っています");
      expect(host.querySelector("button, input, textarea")).toBeNull();
    });

    it("結果の無い質問は、答える欄を出す", () => {
      const host = inConversation(null);
      expect(host.textContent).toContain("回答を待っています");
      expect(host.querySelector("input")).not.toBeNull();
    });
  });

  it("入力の形が違っても落ちない", () => {
    const block = { type: "tool_use", id: "t", name: "AskUserQuestion", input: "壊れた", result: null, resultAgentId: null } as const;
    const { host } = render(<QuestionCard block={block} />);
    expect(host.textContent).toContain("回答を待っています");
  });
});

describe("問いのカードの説明・見本・リンク（#624）", () => {
  const REPO: SessionRepo = { repository: "acme/web-app", commit: "4e1c9a7", redmine: null };
  const input = {
    questions: [
      {
        question: "並び順は",
        header: "並び",
        multiSelect: false,
        options: [
          { label: "新しい順", description: "#108 と src/invoice/list.ts:42 に合わせる", preview: "2026-12-02\n2026-12-01 #9" },
          { label: "古い順", description: "`#12` は外す。[x](javascript:alert(1)) も外す" },
        ],
      },
    ],
  };
  const inRepo = (unit: DisplayUnit, repo: SessionRepo | null = REPO) =>
    render(
      <RefRepoContext value={{ repo: repo?.repository ?? null, redmine: repo?.redmine ?? null, repositories: ["acme/web-app", "acme/plugins", "acme/twin", "example/twin"] }}>
        <SessionRepoContext value={repo}>
          <UnitView unit={unit} images={NO_IMAGES} />
        </SessionRepoContext>
      </RefRepoContext>,
    );
  /** 番号のリンクの、文と行き先 */
  const refsOf = (host: Element) => [...host.querySelectorAll("a[target=_blank]")].map((a) => [a.textContent, a.getAttribute("href")]);

  it("見出し・選択肢の説明・見本を出し、説明の #番号とファイル名:行をセッションのリポジトリへのリンクにする。見本はリンクにしない", () => {
    vi.spyOn(window, "open").mockReturnValue({} as Window);
    const { host } = inRepo(assistant(toolUse("AskUserQuestion", input)));
    expect(host.textContent).toContain("並び");
    expect(host.querySelector('[data-part="preview"]')?.textContent).toBe("2026-12-02\n2026-12-01 #9");
    expect(buttonNamed(host, "#9")).toBeUndefined();
    expect(refsOf(host)).toEqual([["#108", "https://github.com/acme/web-app/issues/108"]]);
    click(buttonNamed(host, "src/invoice/list.ts:42"));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("https://github.com/acme/web-app/blob/4e1c9a7/src/invoice/list.ts#L42");
  });

  it.each([["https://redmine.example.com"], ["http://redmine.example.com"]])("管理先が Redmine（%s）なら、`#R番号` と `redmine#番号` とチケットの URL が Redmine を開き、裸の `#番号` はリンクにしない（#2359）", (url) => {
    const description = `#108 と #R12 と redmine#13 と ${url}/issues/14`;
    const asked = { questions: [{ ...input.questions[0], options: [{ label: "新しい順", description }, { label: "古い順", description: "外す" }] }] };
    const { host } = inRepo(assistant(toolUse("AskUserQuestion", asked)), { ...REPO, redmine: { url } });
    expect(refsOf(host)).toEqual([["#R12", `${url}/issues/12`], ["#R13", `${url}/issues/13`]]);
    click(buttonNamed(host, `${url}/issues/14`));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain(`${url}/issues/14`);
  });

  it("コードの中の #番号と、javascript: のリンクはリンクにしない", () => {
    const { host } = inRepo(assistant(toolUse("AskUserQuestion", input)));
    expect(buttonNamed(host, "#12")).toBeUndefined();
    expect([...host.querySelectorAll("p code")].map((code) => code.textContent)).toEqual(["#12"]);
    expect(buttonNamed(host, "x")).toBeUndefined();
    expect(host.querySelector('a[href^="javascript"]')).toBeNull();
  });

  it("問いと同じ発言の本文は、番号と `ファイル名:行` をリンクにする。リポジトリの分からない会話では、どちらもリンクにしない", () => {
    const text = { type: "text", text: "#108 と a.ts:3 を見てください。\n\n```\n#108\n```" } as const;
    const asked = inRepo(assistant(text, toolUse("AskUserQuestion", input))).host;
    expect(refsOf(asked).map(([name]) => name)).toEqual(["#108", "#108"]);
    expect(buttonNamed(asked, "a.ts:3")).toBeDefined();
    expect(asked.querySelector("pre code")?.textContent).toBe("#108");
    const unknown = inRepo(assistant(text, toolUse("AskUserQuestion", input)), null).host;
    expect(unknown.querySelector("button.nd-link-button, a")).toBeNull();
  });

  describe("ふつうの発言の番号（#1969）", () => {
    const ISSUE = (n: number, repo = "acme/web-app") => `https://github.com/${repo}/issues/${n}`;
    const said = { "AI の発言": (text: string) => assistant({ type: "text", text }), "人の発言": (text: string) => human(text) };
    const speakers = Object.entries(said);

    it("AI の発言の見出し・本文・箇条書き・表の #番号 が、主リポジトリへのリンクになる", () => {
      const { host } = inRepo(assistant({ type: "text", text: "## 見出し #1\n\n本文 **#2**\n\n- 項目 #3\n\n| 番号 |\n| --- |\n| #4 |" }));
      expect(["h3", "p", "li", "td"].map((tag) => host.querySelector(`${tag} a`)?.getAttribute("href"))).toEqual([1, 2, 3, 4].map((n) => ISSUE(n)));
    });

    it.each(speakers)("%s: 3 つの書き方がそれぞれ 1 つのリンクになり、文は変わらない", (_name, unitOf) => {
      const text = "#1968 と devbasex/ai-plugins#7043 と plugins#5 と twin#6 と nowhere#7 を見る";
      const { host } = inRepo(unitOf(text));
      expect(refsOf(host)).toEqual([["#1968", ISSUE(1968)], ["devbasex/ai-plugins#7043", ISSUE(7043, "devbasex/ai-plugins")], ["plugins#5", ISSUE(5, "acme/plugins")]]);
      expect(host.textContent).toContain(text);
    });

    it.each(speakers)("%s: コードの中と、番号でない # はリンクにしない", (_name, unitOf) => {
      const { host } = inRepo(unitOf("`#1` C# &#123; #12a\n\n```\n#2 acme/api#3\n```\n\n#4"));
      expect(refsOf(host)).toEqual([["#4", ISSUE(4)]]);
    });

    it.each(speakers)("%s: 主リポジトリが分からなければ、裸の #番号 だけを文字のまま出す", (_name, unitOf) => {
      expect(refsOf(inRepo(unitOf("#1 と acme/api#2"), null).host)).toEqual([["acme/api#2", ISSUE(2, "acme/api")]]);
    });

    it.each(speakers)("%s: 管理先が Redmine なら、#R番号 がチケットへのリンクになり、裸の #番号 は文字のまま出る", (_name, unitOf) => {
      const { host } = inRepo(unitOf("#R12 と #13"), { ...REPO, redmine: { url: "https://redmine.example.com" } });
      expect(refsOf(host)).toEqual([["#R12", "https://redmine.example.com/issues/12"]]);
    });

    it.each(speakers)("%s: `ファイル名:行` はリンクにしない", (_name, unitOf) => {
      expect(inRepo(unitOf("src/a.ts:3 を見る")).host.querySelector(".nd-unit-body :is(a, button)")).toBeNull();
    });

    it("補った番号は、確認のダイアログを出さずに新しいタブで開くリンクになる", () => {
      const { host } = inRepo(assistant({ type: "text", text: "#1" }));
      const link = host.querySelector<HTMLAnchorElement>("a[data-github-ref]");
      expect([link?.target, link?.rel]).toEqual(["_blank", "noopener noreferrer"]);
      click(link ?? undefined);
      expect(host.querySelector('[role="dialog"]')).toBeNull();
    });

    it("AI が付けたリンクは、中の番号を二重のリンクにせず、行き先も確認のダイアログも変えない", () => {
      const { host } = inRepo(assistant({ type: "text", text: "[#7](https://github.com/acme/api/issues/7) と https://github.com/acme/api/pull/8" }));
      expect(refsOf(host)).toEqual([]);
      expect([...host.querySelectorAll("button.nd-link-button")].map((b) => b.textContent)).toEqual(["#7", "https://github.com/acme/api/pull/8"]);
      click(buttonNamed(host, "#7"));
      expect(host.querySelector('[role="dialog"]')?.textContent).toContain(ISSUE(7, "acme/api"));
    });

    it("行き先を後ろに分けて書いたリンク（`[#7][a]`）の番号を、主リポジトリへ向けない", () => {
      const { host } = inRepo(assistant({ type: "text", text: "[#7][a]\n\n[a]: https://github.com/acme/api/issues/7" }));
      expect(refsOf(host)).toEqual([]);
      expect(host.textContent).toContain("#7");
    });

    it("人の発言の URL とリンクの書き方の中の番号は、書かれた文字のまま出す", () => {
      const text = "https://example.com/?q=#1 と [#2](https://example.com/2)\n  #3";
      const { host } = inRepo(human(text));
      expect(refsOf(host)).toEqual([["#3", ISSUE(3)]]);
      expect(host.querySelector(".nd-plain")?.textContent).toBe(text);
    });
  });
});
