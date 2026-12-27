import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SettingsFileError, loadSettingsFile } from "../lib/settings-file.ts";

const EXAMPLE = new URL("../settings.example.json", import.meta.url).pathname;
const FIXTURE = new URL("./fixtures/settings.json", import.meta.url).pathname;

function tempFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "nd-settings-"));
  const path = join(dir, "settings.json");
  writeFileSync(path, content);
  return path;
}

function catchError(fn: () => unknown): SettingsFileError {
  try {
    fn();
  } catch (e) {
    if (e instanceof SettingsFileError) return e;
    throw e;
  }
  throw new Error("投げなかった");
}

describe("loadSettingsFile", () => {
  it("見本を読むと形に合う値を返す", () => {
    expect(loadSettingsFile(EXAMPLE)).toEqual({
      prefix: "acme",
      environment: "test",
      login: { google: {} },
      budget: { monthly_usd: 30, scope: "tags" },
      ops: { notify_emails: [] },
    });
  });

  it("試験の作り物の値はパイプラインを持つ", () => {
    expect(loadSettingsFile(FIXTURE).pipeline?.repository).toBe("example-org/example-app");
  });

  it("使わなくなったキーは値に入れず、知らせを 1 件ずつ出す", () => {
    const current = { prefix: "acme", environment: "test", login: { google: {} } };
    const notices: string[] = [];
    const settings = loadSettingsFile(tempFile(JSON.stringify({ ...current, network: { vpc_cidr: "10.80.0.0/16" }, progress_db: { max_acu: 2 } })), (line) => notices.push(line));
    expect(settings).toEqual(current);
    expect(notices).toEqual([expect.stringContaining("network は使わなくなったので読み飛ばす"), expect.stringContaining("progress_db は使わなくなったので読み飛ばす")]);
  });

  it("ファイルが無ければ SettingsFileError", () => {
    const e = catchError(() => loadSettingsFile(join(tmpdir(), "nd-no-such-dir", "settings.json")));
    expect(e.issues).toHaveLength(1);
    expect(e.issues[0]).toMatch(/読めない/);
  });

  it("JSON でなければ SettingsFileError", () => {
    const e = catchError(() => loadSettingsFile(tempFile("{ prefix: ")));
    expect(e.issues[0]).toMatch(/JSON/);
  });

  it("形に合わなければ、誤ったキーを 1 件ずつ持つ SettingsFileError", () => {
    const path = tempFile(JSON.stringify({ prefix: "awsome", environment: "test", login: { google: {} }, extra: 1 }));
    const e = catchError(() => loadSettingsFile(path));
    expect(e.issues.length).toBe(2);
    expect(e.issues.some((i) => i.startsWith("prefix:"))).toBe(true);
    expect(e.issues.some((i) => i.startsWith("extra:"))).toBe(true);
  });
});
