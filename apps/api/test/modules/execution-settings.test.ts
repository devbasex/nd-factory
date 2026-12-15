import { describe, expect, it } from "vitest";
import { human, MEMBER, OWNER, refusal, TEAM, world } from "./world.ts";

// execution_settings.get・execution_settings.update

describe("実行の場所（F17 の手元のマシンの部分）", () => {
  it("持ち主だけが手元のマシンに変えられ、ホステッドは断る", async () => {
    const w = world();
    const item = { team_id: TEAM, place: "machine", inference: "managed", version: 1 };
    expect(await w.call(human(OWNER), "execution_settings.update", { ...item, place: "hosted" }, false)).toMatchObject(refusal(403, "place_not_allowed"));
    expect(await w.call(human(MEMBER), "execution_settings.update", item, false)).toMatchObject({ ok: false, status: 403 });
    expect(await w.call(human(OWNER), "execution_settings.update", item, false)).toMatchObject({ ok: true, item: { version: 2 } });
    expect(await w.call(human(OWNER), "execution_settings.update", item, false)).toMatchObject(refusal(409, "version_mismatch"));
    expect((await w.read(human(MEMBER), "execution_settings.get", { team_id: TEAM })).item).toMatchObject({ place: "machine", version: 2 });
  });
});
