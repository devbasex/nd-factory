import { globSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 型検査に使う TypeScript の版（#4247）。`tsc` とだけ書くと、lint などが読む 6 系と型検査の 7 系のどちらが動くか決まらない
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TYPECHECK = "typescript-for-typecheck";

type Manifest = { version?: string; workspaces?: string[]; scripts?: Record<string, string>; devDependencies?: Record<string, string> };
const manifest = (path: string) => JSON.parse(readFileSync(join(ROOT, path), "utf8")) as Manifest;

describe("型検査の TypeScript", () => {
  const root = manifest("package.json");
  const workspaces = (root.workspaces ?? []).flatMap((pattern) => globSync(`${pattern}/tsconfig.json`, { cwd: ROOT })).map(dirname);

  it("tsconfig.json を持つワークスペースは、どれも型検査用の別名の TypeScript で検査する", () => {
    expect(workspaces.length).toBeGreaterThan(0);
    for (const workspace of workspaces) {
      const up = workspace.split("/").map(() => "..").join("/");
      expect(manifest(join(workspace, "package.json")).scripts?.["typecheck"], workspace).toBe(`node ${up}/node_modules/${TYPECHECK}/bin/tsc --noEmit -p .`);
    }
  });

  it("入っているのは、型検査が 7 以上で、lint などが読む typescript は 6 系", () => {
    expect(Number(manifest(`node_modules/${TYPECHECK}/package.json`).version?.split(".")[0])).toBeGreaterThanOrEqual(7);
    expect(manifest("node_modules/typescript/package.json").version).toMatch(/^6\./);
  });
});
