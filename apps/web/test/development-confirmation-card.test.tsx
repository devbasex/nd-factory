import type { DevelopmentConfirmationCard } from "@nd-factory/contracts/development/confirmation";
import { contentDigest } from "@nd-factory/core/development/content-digest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { RouteClient } from "../src/app/operations.ts";
import { DevelopmentConfirmationContext } from "../src/screens/local/development-confirmation-card.tsx";
import { NO_SUBAGENTS, ToolCallCard } from "../src/screens/local/tool-view.tsx";
import { developmentConfirmationOf } from "../src/transcript/development-confirmation.ts";
import type { AssistantBlock, ToolResult } from "../src/transcript/types.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";
import { installLocks } from "./support/signout-env.ts";

// 開発への移行で渡すものの確認のカード（issues/3476/design.md の「渡してよい印」）

const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const [HOME, PROJECT, TEAM] = [id("prj", "a109"), id("prj", "a101"), id("team", "a001")];
const FOLDER = "developments/2026-12-30-sample";
const COMMIT = "c".repeat(40);
const TEXTS: Record<string, string> = {
  "files/docs/requirements.md": "# 要求\n<!-- 見えないメモ -->\n問い合わせ先は ops@example.com",
  "issues/1.md": "# 最初の Issue\n受け入れ条件",
  "message.md": "まず一覧から始めてください",
  "withheld.md": "- 会話の記録: 個人の情報を含む",
};
const CARD: DevelopmentConfirmationCard = {
  card: "development_confirmation",
  source: { project_id: HOME, repository: "acme/ndf-home", commit: COMMIT, folder: FOLDER },
  destination: { repository: { id: 2001, name: "acme/sample" }, visibility: "private", project: { project_id: PROJECT, name: "見本のプロジェクト" }, team: { team_id: TEAM, name: "見本のチーム" } },
  files: ["files/docs/requirements.md", "issues/1.md", "message.md"],
  findings: [
    { path: "files/docs/requirements.md", line: 3 },
    { path: "files/docs/requirements.md", line: null },
  ],
};
const digestOf = (texts: Record<string, string>) => contentDigest(CARD.files.map((path) => ({ path, bytes: new TextEncoder().encode(texts[path]) })));

type Options = { card?: DevelopmentConfirmationCard; missing?: string; refused?: string; on?: boolean };
async function open({ card = CARD, missing, refused, on = true }: Options = {}) {
  let marks: unknown[] = [];
  const state = { missing };
  const { client, calls } = clientOf({
    "documents.get": (item) => {
      const path = String(item["path"]).slice(FOLDER.length + 1);
      return path === state.missing ? { ok: false, status: 409, reason: "document_not_found" } : { ok: true, item: { ...item, format: "markdown", text: TEXTS[path] } };
    },
    "development_confirmations.list": () => ({ ok: true, items: marks, next_cursor: null }),
    "development_confirmations.create": ({ digest }) => {
      if (refused !== undefined) return { ok: false, status: 409, reason: refused };
      const confirmation_id = id("dcf", "fd01");
      marks = [{ confirmation_id, digest, destination: { repository_id: 2001, visibility: card.destination.visibility, project_id: PROJECT, team_id: TEAM }, valid: true, created_at: "2026-01-03T00:00:00.000Z", expires_at: "2026-02-02T00:00:00.000Z" }];
      return { ok: true, item: { confirmation_id } };
    },
  });
  const block: Extract<AssistantBlock, { type: "tool_use" }> = { type: "tool_use", id: "toolu_1", name: "Bash", input: {}, result: { isError: false, parts: [{ type: "text", text: JSON.stringify(card) }] }, resultAgentId: null };
  const access = { client: client as unknown as RouteClient<"R17">, io, returnTo: "/" };
  const { host } = render(
    <FeatureFlagsContext value={new Map([["development_start", on]])}>
      <DevelopmentConfirmationContext value={access}>
        <ToolCallCard block={block} images={{ load: () => Promise.reject(new Error("読まない")) }} subagents={NO_SUBAGENTS} />
      </DevelopmentConfirmationContext>
    </FeatureFlagsContext>,
  );
  await settle();
  const part = (name: string) => host.querySelector(`[data-part="${name}"]`)?.textContent;
  return { host, calls, state, part, created: () => calls.filter(({ name }) => name === "development_confirmations.create").map(({ item }) => item) };
}

beforeEach(() => {
  installLocks();
  sessionStorage.clear();
});
afterEach(unmountAll);

describe("確認のカードの読み方", () => {
  const printed = (text: string, isError = false): ToolResult => ({ isError, parts: [{ type: "text", text }] });
  const LINE = JSON.stringify(CARD);

  it("後ろに別の出力が続いても読み、2 つあれば後ろのほうを読む", () => {
    const older = JSON.stringify({ ...CARD, source: { ...CARD.source, commit: "d".repeat(40) } });
    expect(developmentConfirmationOf(printed(`${older}\n${LINE}\n{"ok":true}\nexit=0\n`))).toEqual(CARD);
  });

  it("失敗した結果と、形の合わない行だけの結果は読まない", () => {
    expect(developmentConfirmationOf(printed(`${LINE}\nexit=1`, true))).toBeNull();
    expect(developmentConfirmationOf(printed(`${JSON.stringify({ ...CARD, files: [] })}\n{"ok":true}\nexit=0`))).toBeNull();
  });
});

describe("確認のカード", () => {
  it("送り先・読める人・プロジェクト・チームと、文書・Issue・依頼の全文と、見つけた所と、渡さないものの一覧を出す", async () => {
    const { host, calls, part } = await open();
    const details = host.querySelector(".nd-detail")?.textContent;
    for (const text of ["acme/sample", "チームの人と、GitHub でこのリポジトリを読める人が読めます", "見本のプロジェクト", "見本のチーム"]) expect(details).toContain(text);
    expect(host.textContent).not.toContain("だれでも読めます");
    // 整えて描くと隠れるコメントも、全文として出る
    expect(part("documents")).toContain(TEXTS["files/docs/requirements.md"]);
    expect(part("issues")).toContain(TEXTS["issues/1.md"]);
    expect(part("message")).toContain(TEXTS["message.md"]);
    expect(part("withheld")).toContain(TEXTS["withheld.md"]);
    // 見つけた文字はカードの結果に無く、読んだ文書の行から出す。ファイルの名前で見つけた所は、パスだけを出す
    const found = [...host.querySelectorAll('[data-part="findings"] li')].map(({ textContent }) => textContent);
    expect(found).toEqual(["files/docs/requirements.md の 3 行目: 問い合わせ先は ops@example.com", "files/docs/requirements.md"]);
    const read = calls.filter(({ name }) => name === "documents.get").map(({ item }) => item);
    expect(read).toHaveLength(4);
    expect(read.every((item) => item["commit"] === COMMIT && item["project_id"] === HOME)).toBe(true);
  });

  it("公開のリポジトリなら「だれでも読めます」と出す", async () => {
    const { host } = await open({ card: { ...CARD, destination: { ...CARD.destination, visibility: "public" } } });
    expect(host.querySelector(".nd-detail strong")?.textContent).toContain("だれでも読めます");
  });

  it("「この内容で渡す」で、見えていた版の要約値と渡す先に印が付き、確認したことを出す", async () => {
    const { host, created } = await open();
    click(buttonNamed(host, "この内容で渡す"));
    await settle();
    expect(created()).toEqual([expect.objectContaining({ digest: digestOf(TEXTS), repository_id: 2001, project_id: PROJECT, seen: { visibility: "private", team_id: TEAM } })]);
    // 中身は送らない
    expect(JSON.stringify(created())).not.toContain("問い合わせ先");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("この内容を渡してよいことを確認しました。");
    expect(buttonNamed(host, "この内容で渡す")).toBeUndefined();
  });

  it.each(["issues/1.md", "withheld.md"])("%s を読めなければ渡せず、読み直すと渡せる", async (missing) => {
    const { host, state } = await open({ missing });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("まだ渡せません");
    expect(buttonNamed(host, "この内容で渡す")).toBeUndefined();
    delete state.missing;
    click(buttonNamed(host, "読み直す"));
    await settle();
    expect(buttonNamed(host, "この内容で渡す")).toBeDefined();
  });

  it("カードを出した後に渡す先が変わっていれば、カードの出し直しを頼むよう出す", async () => {
    const { host } = await open({ refused: "state_mismatch" });
    click(buttonNamed(host, "この内容で渡す"));
    await settle();
    expect(host.textContent).toContain("会話で、カードを出し直すよう頼んでください");
  });

  it("フィーチャートグルが Off の間は、カードを出さず、文書も読まない", async () => {
    const { host, calls } = await open({ on: false });
    expect(host.querySelector(".nd-handoff-card")).toBeNull();
    expect(calls).toEqual([]);
  });
});
