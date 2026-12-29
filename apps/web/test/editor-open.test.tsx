// @vitest-environment jsdom
import type { EditorFileTarget } from "@nd-factory/core/editor-relay";
import { afterEach, describe, expect, it, vi } from "vitest";
import { diffFileTargets, EditorFileButton, EditorOpenerContext, fileRefOf } from "../src/screens/local/editor-open.tsx";
import { DiffText } from "../src/screens/shared/diff-text.tsx";
import { click, render, unmountAll } from "./support/render.tsx";

// 判断資料の根拠と承認資料の差分のファイルの名前から、エディターでその行を開く入口（docs/nd-factory/detail/web-panels.md の「エディターのパネル」）

const DIFF = ["diff --git a/docs/design.md b/docs/design.md", "--- a/docs/design.md", "+++ b/docs/design.md", "@@ -10,2 +12,3 @@", "+本文", "diff --git a/old.ts b/old.ts", "--- a/old.ts", "+++ /dev/null"].join("\n");

afterEach(unmountAll);

describe("根拠のファイルの名前", () => {
  it.each([
    ["src/env.ts:10-12", { path: "src/env.ts", line: 10 }],
    ["src/env.ts:7", { path: "src/env.ts", line: 7 }],
    ["src/env.ts", { path: "src/env.ts", line: 1 }],
  ])("%s を、開くファイルと行にする", (ref, target) => {
    expect(fileRefOf(ref)).toMatchObject(target);
  });

  it("サブリポジトリの資料なら、そのリポジトリのファイルを指す", () => {
    expect(fileRefOf("src/env.ts:1", { issue: null, repo: "acme/ui" })).toMatchObject({ repo: "acme/ui", path: "src/env.ts" });
  });
});

describe("差分のファイルの名前", () => {
  const show = (open: ((target: EditorFileTarget) => void) | null) =>
    render(
      <EditorOpenerContext value={open}>
        <DiffText text={DIFF} files={diffFileTargets(DIFF, { repo: "acme/ui", issue: 12 })} />
      </EditorOpenerContext>,
    ).host;

  it("変更後のファイルの名前だけをボタンにし、押すと、実行のリポジトリと Issue の、最初の塊の行を開く", () => {
    const open = vi.fn();
    const buttons = show(open).querySelectorAll("button");
    expect([...buttons].map((one) => one.textContent)).toEqual(["+++ b/docs/design.md"]);
    click(buttons[0]!);
    expect(open.mock.calls).toEqual([[expect.objectContaining({ repo: "acme/ui", issue: 12, path: "docs/design.md", line: 12 })]]);
  });

  it("エディターを開けない所では、文字のまま出す", () => {
    const host = show(null);
    expect([host.querySelector("button"), host.textContent]).toEqual([null, `${DIFF}\n`]);
    expect(render(<EditorFileButton target={null}>a.ts</EditorFileButton>).host.textContent).toBe("a.ts");
  });
});
