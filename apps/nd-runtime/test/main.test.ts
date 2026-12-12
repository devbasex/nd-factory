import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/main.ts";
import { fakeIo } from "./support.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "nd-runtime-main-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("main", () => {
  it("run は root（sudo）で動いていれば、終了コード 2 で止まる", async () => {
    const fake = fakeIo({ home });
    expect(await main(["run"], {}, { io: fake.io, uid: 0 })).toBe(2);
    expect(fake.err.join("\n")).toContain("root");
  });

  it("run は登録を終えていなければ、先に register を打つよう案内して終了コード 1", async () => {
    const fake = fakeIo({ home, env: { XDG_STATE_HOME: join(home, "state") } });
    expect(await main(["run"], fake.io.env, { io: fake.io, uid: 1000 })).toBe(1);
    expect(fake.err.join("\n")).toContain("register");
  });

  it("run に余計な引数を付けると終了コード 2", async () => {
    const fake = fakeIo({ home });
    expect(await main(["run", "--bogus"], {}, { io: fake.io, uid: 1000 })).toBe(2);
  });
});
