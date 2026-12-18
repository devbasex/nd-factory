import { describe, expect, it } from "vitest";
import { human, MEMBER, OWNER, refusal, TEAM, world } from "./world.ts";

// execution_settings.get・execution_settings.update

describe("推論の手段（F17）", () => {
  it("持ち主だけが推論の手段を変えられ、実行の場所は受けない", async () => {
    const w = world();
    const item = { team_id: TEAM, inference: "byok", version: 1 };
    expect(await w.call(human(OWNER), "execution_settings.update", { ...item, place: "machine" }, false)).toMatchObject({ ok: false, status: 400 });
    expect(await w.call(human(MEMBER), "execution_settings.update", item, false)).toMatchObject({ ok: false, status: 403 });
    expect(await w.call(human(OWNER), "execution_settings.update", item, false)).toMatchObject({ ok: true, item: { version: 2 } });
    expect(await w.call(human(OWNER), "execution_settings.update", item, false)).toMatchObject(refusal(409, "version_mismatch"));
    expect((await w.read(human(MEMBER), "execution_settings.get", { team_id: TEAM })).item).toEqual({ team_id: TEAM, inference: "byok", version: 2 });
  });
});
