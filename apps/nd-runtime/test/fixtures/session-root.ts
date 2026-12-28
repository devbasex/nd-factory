import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";

/** このテストの作業の置き場。`useSessionRoot` を呼んだファイルで、テストごとに作り直す */
export let root: string;

/** テストごとに、偽の nd ランタイムの配布物を置いた作業の置き場を作り、終わりに消す。テストのファイルの先頭で 1 回呼ぶ */
export function useSessionRoot(): void {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "nd-runtime-sessions-"));
    await writeFile(join(root, "nd-runtime.mjs"), "// runtime");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
}
