import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// nd-factory のセッションが持つ手段を、NDF のオーガナイザーの目録へ渡す設定 organizer.commands（#1373）。
// 形は NDF の scoped-settings.schema.json（devbasex/ai-plugins#6510）が決める。NDF が読めない行は、目録にも時機の知らせにも出ない
const root = new URL("../../", import.meta.url);
const settings = JSON.parse(readFileSync(new URL(".ndf/settings.json", root), "utf8")) as { organizer?: { commands?: Record<string, Record<string, unknown>> } };
const commands = settings.organizer?.commands ?? {};
const KEYS = new Set(["when", "command", "avoid", "window", "events"]);
const EVENTS = new Set(["approval", "escalated", "human_work", "newer_version"]);

describe("organizer.commands", () => {
  it.each(Object.entries(commands))("%s は NDF の形の行で、nd-factory のフロントの会話にだけ出す", (_name, row) => {
    expect(Object.keys(row).filter((key) => !KEYS.has(key))).toEqual([]);
    expect(row["when"]).toEqual(expect.stringMatching(/\S/));
    expect(row["command"]).toEqual(expect.stringMatching(/\S/));
    expect((row["events"] as string[]).filter((event) => !EVENTS.has(event))).toEqual([]);
    // nd-doc・nd-approvals・session.sh はセッションのコンテナに、deploy-notice が使う AWS の連携はフロントから始めたセッションにしか無いので、手元の CLI の会話には出さない
    expect(row["window"]).toBe("screen");
  });

  it("承認ゲートと新しいバージョンの出来事に、nd-factory の手段を添える。人の作業は受け入れテストのカードに出るので、共有文書を直す手段を添えない（#2669）", () => {
    const byEvent = (event: string) => Object.values(commands).filter((row) => (row["events"] as string[]).includes(event)).map((row) => row["command"]);
    expect(byEvent("approval")).toEqual(["nd-approvals"]);
    expect(byEvent("human_work")).toEqual([]);
    expect(commands["nd-doc-update"]?.["command"]).toBe("nd-doc get <URL> <フォルダ> && nd-doc publish <ファイル> --url <URL>");
    expect(byEvent("newer_version")).toEqual(["bash /opt/nd-session/session.sh update-ndf"]);
  });

  it("使われ方の少ない機能を書くファイルは、NDF の見張りが読む場所と同じで、Git に入らない", () => {
    const project = JSON.parse(readFileSync(new URL(".ndf/project.json", root), "utf8")) as { workflow: { health: { items: Record<string, { file: string }> } } };
    const file = project.workflow.health.items["unused-features"]!.file;
    expect(commands["nd-feature-usage"]?.["command"]).toBe(`nd-feature-usage /work/nd-factory/${file}`);
    expect(readFileSync(new URL(".ndf/.gitignore", root), "utf8").split("\n").map((line) => `.ndf/${line}`)).toContain(file);
  });

  it("反映の失敗の知らせは、根の package.json のスクリプトを打ち、知らせた記録は Git に入らない（#2838）", () => {
    const { scripts } = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as { scripts: Record<string, string> };
    expect(commands["deploy-notice"]?.["command"]).toBe("npm run --silent --prefix /work/nd-factory deploy-notice");
    expect(scripts["deploy-notice"]).toBe("node tools/checks/src/deploy-notice.ts");
    expect(readFileSync(new URL(".ndf/.gitignore", root), "utf8").split("\n")).toContain("deploy-notice.json");
  });

  it("NDF を上げるコマンドは、セッションのコンテナの手順にある", () => {
    const script = readFileSync(new URL("apps/nd-runtime/session/session.sh", root), "utf8");
    expect(script).toMatch(/^update-ndf\)$/m);
  });
});
