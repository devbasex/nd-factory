// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { MalformedAsks } from "../src/screens/waiting-list.tsx";
import { render, unmountAll } from "./support/render.tsx";

// 「承認待ち・問い合わせ」の一覧の上に出す、形に合わない質問と検証依頼（#3490）

afterEach(unmountAll);

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SESSION = "ses_01935b4e-7c2a-7d10-8f3e-00000000e202";
const ID = "0123456789abcdef0123456789abcdef";
const linesOf = (malformed_asks: unknown): (string | null)[] => {
  const feed = { ...NO_FEED, machines: [{ machine_id: MACHINE, malformed_asks }], containers: [{ machine_id: MACHINE, session_id: SESSION, name: "請求の作業" }] } as unknown as SessionFeed;
  const { host } = render(
    <SessionFeedContext value={feed}>
      <MalformedAsks />
    </SessionFeedContext>,
  );
  return [...host.querySelectorAll("[data-malformed-ask]")].map((line) => line.textContent);
};

it("1 件を 1 行で、種類・セッションの名前・ID・合わない項目の名前とともに出す", () => {
  const lines = linesOf([
    { container_id: SESSION, question_id: ID, kind: "ask", fields: ["findings", "options.label"] },
    { container_id: SESSION, question_id: null, kind: "verify", fields: ["id", "request.steps"] },
  ]);
  expect(lines).toHaveLength(2);
  for (const part of ["質問", "請求の作業", ID, "findings, options.label"]) expect(lines[0]).toContain(part);
  for (const part of ["検証依頼", "請求の作業", "不明", "id, request.steps"]) expect(lines[1]).toContain(part);
});

it("無くなれば出さない。項目ができる前に端末へ置いた写しでも落ちない", () => {
  expect(linesOf([])).toEqual([]);
  expect(linesOf(undefined)).toEqual([]);
});
