import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { editorFilesArgs } from "../src/editor.ts";

// セッションのエディターの、コンテナの側の決まり（session-editor.md・session-editor-files.md）

const session = (name: string): string => fileURLToPath(new URL(`../session/${name}`, import.meta.url));

describe("セッションのイメージ", () => {
  it.each(["base.Dockerfile", "Dockerfile", "project.Dockerfile", "session.sh"])("%s は code-server を入れず、起こさない（#1739）", async (name) => {
    expect(await readFile(session(name), "utf8")).not.toMatch(/code-server|EXTENSIONS_GALLERY|open-vsx/i);
  });

  it.each(["editor", "editor-open", "editor-readonly"])("session.sh は、code-server の手順 %s を受けない", async (step) => {
    const code = await new Promise((resolve) => execFile("bash", [session("session.sh"), step, "acme/web"], (error) => resolve(error?.code ?? 0)));
    expect(code).toBe(2);
  });
});

describe("editorFilesArgs", () => {
  it("docker exec -i で editor-files を打ち、ポートの公開も権限の追加も環境変数も渡さない", () => {
    expect(editorFilesArgs("nd-s-1", "acme/web")).toEqual(["exec", "--interactive", "nd-s-1", "bash", "/opt/nd-session/session.sh", "editor-files", "acme/web"]);
  });
});
