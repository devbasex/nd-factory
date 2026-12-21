import { expiredReleaseFlags, FEATURE_FLAGS, type FlagDefinition } from "@nd-factory/contracts/feature-flags";
import { describe, expect, it } from "vitest";

// フィーチャートグルの片付けの期限の検査（#1750。docs/nd-factory/detail/saas-admin.md の「片付けの期限」）。
// 種類「リリース」のフラグは片付けの期限（足した日から 90 日）を持ち、過ぎると CI を落とす。トグルを外すか、理由を書いて期限を延ばす

const today = (): string => new Date().toISOString().slice(0, 10);
const isDate = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

const release = (removeBy: string): FlagDefinition => ({ descriptionKey: "feature_flag.example", defaultValue: false, kind: "release", removeBy, issue: "#1750" });
const ops: FlagDefinition = { descriptionKey: "feature_flag.example", defaultValue: false, kind: "ops", removeBy: null, issue: "#1750" };

describe("フィーチャートグルの片付けの期限", () => {
  it("定義のリリースのフラグに、片付けの期限を過ぎたものが無い", () => {
    expect(expiredReleaseFlags(FEATURE_FLAGS, today())).toEqual([]);
  });

  it("定義のリリースのフラグの期限は、実在する日付（YYYY-MM-DD）", () => {
    const releases: [string, FlagDefinition][] = Object.entries(FEATURE_FLAGS);
    for (const [name, def] of releases) if (def.kind === "release") expect(isDate(def.removeBy), name).toBe(true);
  });

  it("期限を過ぎたリリースのフラグがあると、その名前を返して検査を落とす", () => {
    const flags = { "guide.old": release("2026-12-20"), "guide.new": release("2027-03-01"), "notice.mail": ops };
    expect(expiredReleaseFlags(flags, "2026-12-21")).toEqual(["guide.old"]);
  });

  it("期限の日の当日までは過ぎていない。運用のフラグは期限を持たず、落とさない", () => {
    expect(expiredReleaseFlags({ "guide.today": release("2026-12-21"), "notice.mail": ops }, "2026-12-21")).toEqual([]);
  });
});
