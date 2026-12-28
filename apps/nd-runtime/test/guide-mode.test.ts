import { describe, expect, it } from "vitest";
import { createGuideModeHolder } from "../src/guide-mode.ts";
import type { PcSettings } from "../src/ndf-settings.ts";

const json = (data: object): string => JSON.stringify(data);
const read = (files: PcSettings): object => Object.fromEntries(Object.entries(files).map(([scope, text]) => [scope, JSON.parse(text)]));
const holding = (...modes: Parameters<ReturnType<typeof createGuideModeHolder>["accept"]>[0][]) => {
  const holder = createGuideModeHolder();
  for (const mode of modes) holder.accept(mode);
  return holder;
};

describe("createGuideModeHolder: セッションのコンテナへ渡す設定（#1709）", () => {
  it("ビギナーモードなら段階 starter とトグルを重ね、ほかの値を残す", () => {
    expect(read(holding("beginner").settingsFor({ user: json({ version: 1, features: { digest: false, beginner_mode: false } }), pc: json({ version: 1, sample: 1 }) }))).toEqual({
      user: { version: 1, features: { digest: false, beginner_mode: true }, beginner: { stage: "starter" } },
      pc: { version: 1, sample: 1 },
    });
  });

  it("使うかは進め方が決めるので、所有PC に書いた Off は渡さない", () => {
    expect(read(holding("beginner").settingsFor({ pc: json({ version: 1, sample: 1, features: { beginner_mode: false } }) }))).toMatchObject({ pc: { version: 1, sample: 1 } });
    expect(read(holding("beginner").settingsFor({ pc: json({ version: 1, features: { beginner_mode: false } }) }))["pc" as never]).toEqual({ version: 1 });
  });

  it("本人が書いた段階は、守りを緩めないよう残す", () => {
    expect(read(holding("beginner").settingsFor({ user: json({ version: 1, beginner: { stage: "grade3" } }) }))).toMatchObject({ user: { beginner: { stage: "grade3" } } });
  });

  it("通常モードなら何も重ねない。PC にファイルが無ければ空を渡し、前に渡した段階を消す", () => {
    const files = { user: json({ version: 1, sample: 1 }), pc: json({ version: 1 }) };
    expect(holding("standard").settingsFor(files)).toEqual(files);
    expect(read(holding("standard").settingsFor({}))).toEqual({ user: { version: 1 } });
  });

  it("応答を受けるまではユーザーの設定を渡さない。進め方を載せない前の版の API なら、PC の設定のまま渡す", () => {
    const files = { user: json({ version: 1 }), pc: json({ version: 1 }) };
    expect(holding().settingsFor(files)).toEqual({ pc: files.pc });
    expect(holding(undefined).settingsFor(files)).toEqual(files);
    expect(holding(undefined).settingsFor({})).toEqual({});
  });

  it("値の無い応答では前の値を保ち、変わったときだけ真を返す", () => {
    const holder = holding("beginner");
    expect(holder.accept(undefined)).toBe(false);
    expect(read(holder.settingsFor({}))).toMatchObject({ user: { beginner: { stage: "starter" } } });
    expect(holder.accept("beginner")).toBe(false);
    expect(holder.accept("standard")).toBe(true);
  });

  it("JSON として読めないファイルは、NDF が断って知らせるよう、そのまま渡す", () => {
    expect(holding("beginner").settingsFor({ user: "{bad", pc: "{bad" })).toEqual({ user: "{bad", pc: "{bad" });
  });
});
