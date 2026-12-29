// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { GithubDialog, GithubRequests } from "../src/screens/local/github-requests.tsx";
import { NOW, render, unmountAll } from "./support/render.tsx";

// 出せなかった文の行の、確かめる先のリンクと本文（docs/nd-factory/detail/work-repository.md の「GitHub の仲立ち」）

type Row = Record<string, unknown>;
const OWNER = { userId: "usr_example-a", fingerprint: "fp-a" };
const TARGET = { machineId: "mch_01935b4e-7c2a-7d10-8f3e-00000000e201", sessionId: "ses_01935b4e-7c2a-7d10-8f3e-00000000e421", returnTo: "/" };
const REPOSITORY = "https://github.com/acme/oss-kit";
const ISSUE = { action: "issue", title: "acme/oss-kit の手順が古い", body: "本文" };
const COMMENT = { action: "comment", number: 7, body: "本文" };

const io = {
  online: () => true,
  readTime: async () => null,
  device: null,
  auth: { current: () => OWNER, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => Date.now() },
} as unknown as ScreenIo;

const failedRow = (over: Row): Row => ({
  machine_id: TARGET.machineId,
  session_id: TARGET.sessionId,
  request_id: "01935b4e-7c2a-7d10-8f3e-00000000f502",
  repository: "acme/oss-kit",
  visibility: "public",
  publication: ISSUE,
  state: "failed",
  url: null,
  problem: "failed",
  dismissed: false,
  created_at: "2026-01-03T00:00:00.000Z",
  updated_at: "2026-01-03T00:00:00.000Z",
  ...over,
});

async function open(row: Row, locale: "ja" | "en" = "ja") {
  const client = {
    call: async () => ({ kind: "response", status: 200, result: { ok: true, results: [{ ok: true, items: [{ ...row }], next_cursor: null }] }, retryAfter: null, date: null, owner: OWNER }),
  } as unknown as RouteClient<"R17">;
  const Part = row["dismissed"] === true ? GithubDialog : GithubRequests;
  const { host } = render(<Part client={client} io={io} {...TARGET} onClose={() => {}} />, createI18n(locale, "UTC", () => NOW));
  await act(async () => await vi.advanceTimersByTimeAsync(0));
  return host;
}
const links = (host: HTMLElement) => [...host.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe("出せなかった文の行", () => {
  const search = `${REPOSITORY}/issues?${new URLSearchParams({ q: 'is:issue in:title "acme/oss-kit の手順が古い"' })}`;
  const cases = [
    ["unknown", ISSUE, search],
    ["unknown", COMMENT, `${REPOSITORY}/issues/7`],
    ["failed", ISSUE, REPOSITORY],
    ["failed", COMMENT, `${REPOSITORY}/issues/7`],
    ["repository_changed", ISSUE, REPOSITORY],
    ["repository_changed", COMMENT, REPOSITORY],
  ] as const;
  for (const dismissed of [false, true]) {
    it.each(cases)(`宛先と、確かめる先のリンクを出す（${dismissed ? "ダイアログ" : "会話の末尾"}）: %s %o`, async (problem, publication, href) => {
      const place = publication.action === "comment" ? ["#7", `${REPOSITORY}/issues/7`] : ["acme/oss-kit", `${REPOSITORY}/issues`];
      expect(links(await open(failedRow({ problem, publication, dismissed })))).toEqual([place, ["GitHub で確認する", href]]);
    });
  }

  it.each([
    ["ja", ISSUE, "acme/oss-kit へ出す Issue「acme/oss-kit の手順が古い」"],
    ["en", ISSUE, "Issue for acme/oss-kit: acme/oss-kit の手順が古い"],
    ["en", COMMENT, "Comment on acme/oss-kit #7"],
  ] as const)("宛先をリンクにしても、行の名前は変わらない: %s %o", async (locale, publication, name) => {
    const host = await open(failedRow({ publication }), locale);
    expect(host.querySelector(".nd-plain")?.textContent).toBe(name);
  });

  it("題と本文の中の HTML と画像は、文字のまま出す", async () => {
    const title = "<b>題</b>";
    const body = '<img src="https://example.com/a.png"> ![図](https://example.com/b.png) <script>1</script>';
    const host = await open(failedRow({ publication: { action: "issue", title, body } }));
    expect(host.querySelector('[data-part="github-unsent"] .nd-plain')?.textContent).toBe(body);
    expect(host.textContent).toContain(title);
    expect(host.querySelector("img, script, b")).toBeNull();
  });
});

describe("会話を開いている間に出し終えた文", () => {
  it("結果とリンクを会話の末尾に出し、しばらくすると外す", async () => {
    const row = failedRow({ state: "sending", problem: null });
    const host = await open(row);
    const pass = (ms: number) => act(async () => await vi.advanceTimersByTimeAsync(ms));
    expect(host.textContent).toContain("送信中");
    Object.assign(row, { state: "sent", url: `${REPOSITORY}/issues/12` });
    await pass(6_000);
    expect(links(host)).toContainEqual(["GitHub で開く", `${REPOSITORY}/issues/12`]);
    await pass(70_000);
    expect(host.querySelector('[data-part="github-requests"]')).toBeNull();
  });
});
