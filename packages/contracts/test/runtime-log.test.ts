import { describe, expect, it } from "vitest";
import { RUNTIME_LOG_KINDS, RUNTIME_LOG_LINES, type RuntimeLogName } from "../src/runtime-log.ts";

type Line = { kind: string; scope: string; shown?: readonly string[]; hidden?: readonly string[]; sessionOptional?: true };
const lines = Object.entries(RUNTIME_LOG_LINES) as [RuntimeLogName, Line][];
const named = (names: readonly RuntimeLogName[]): [RuntimeLogName, Line][] => names.map((name) => [name, RUNTIME_LOG_LINES[name]]);

describe("nd ランタイムのログの行の対応表", () => {
  it.each(named(["storage_sessions_resume_asked", "containers_swept", "sessions_stopped_for_os", "host_disk_not_delivered", "secret_checks_started"]))("ほかのセッションの数が入る %s は、出さない", (_name, line) => {
    expect(line.scope).toBe("none");
  });

  it.each(named(["session_project_dockerfile", "approval_rejected", "settings_planned", "terminal_opened", "editor_linked", "browser_linked", "response_invalid", "dev_container_problem"]))("どのセッションの行か分からない %s は、出さない", (_name, line) => {
    expect(line.scope).toBe("none");
  });

  it("出さない行は、出す項目を持たない", () => {
    expect(lines.filter(([, line]) => line.scope === "none" && line.shown !== undefined)).toEqual([]);
  });

  it("セッションの行と要求の失敗の行だけが、セッションの ID を持つ", () => {
    const withId = lines.filter(([, line]) => [...(line.shown ?? []), ...(line.hidden ?? [])].includes("session_id")).map(([name]) => name);
    expect(withId).toEqual(lines.filter(([, line]) => line.scope === "session" || line.scope === "request").map(([name]) => name));
  });

  it("PC を特定できる値とパスの項目を、出す項目に入れない", () => {
    const names = new Set(lines.flatMap(([, line]) => line.shown ?? []));
    for (const name of ["machine_id", "api", "key_storage", "detail", "pid", "path", "container_id", "container_name", "repository", "token"]) expect(names).not.toContain(name);
  });

  it("どの種類にも行がある", () => {
    expect(new Set(lines.map(([, line]) => line.kind))).toEqual(new Set(RUNTIME_LOG_KINDS));
  });
});
