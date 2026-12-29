import { DATA_FORMS } from "@nd-factory/contracts/data-form";
import { readRow, rowCodec } from "@nd-factory/contracts/row-codec";
import { overwriteRow } from "@nd-factory/contracts/rows/common";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { putIfAbsent, replaceRead, rowToCreate, writeAtomically } from "../src/conditional-write.ts";
import { type FormChange, ownRowCodec, sharedRowCodec } from "../src/data-form-writes.ts";
import { stableReadsTo } from "../src/stable-reads.ts";
import { fakeTable } from "./fakes/table.ts";

const USER = "usr_01890a5d-ac96-774b-bcce-b302099a8057";
const USER_KEY = { pk: `USER#${USER}`, sk: "USER" };
const FORM = DATA_FORMS.writes;
const NO_STABLE = stableReadsTo({});
const OLD_STABLE = stableReadsTo({ STABLE_DATA_READS_TO: String(FORM - 1) });
const NEW_STABLE = stableReadsTo({ STABLE_DATA_READS_TO: String(FORM) });

// 版 2 で label を足した、作り物の行
const keyOf = () => ({ pk: "SAMPLE", sk: "SAMPLE" });
const v2 = overwriteRow(2, { title: z.string(), label: z.string().optional() });
const spec = {
  latest: { version: 2, schema: v2 },
  previous: {
    version: 1,
    schema: overwriteRow(1, { title: z.string() }),
    upgrade: (row: object) => ({ ...row, schema_version: 2 }) as z.infer<typeof v2>,
    downgrade: ({ label: _label, ...row }: z.infer<typeof v2>) => ({ ...row, schema_version: 1 as const }),
  },
  keyOf,
};
const CHANGE: FormChange<z.infer<typeof v2>> = { form: FORM, next: rowCodec({ ...spec, writeVersion: 2 }), stable: rowCodec({ ...spec, writeVersion: 1 }) };

let table: ReturnType<typeof fakeTable>;
beforeEach(() => {
  table = fakeTable();
});

function seedUser(over: { release_channel?: "stable" | "dev"; data_form?: number } = {}) {
  table.seed("users", rowToCreate(userCodec, { version: 1, user_id: USER, login_count: 1, display_name: "acme", created_at: "2026-12-29T00:00:00.000Z", ...over }));
}
const dataForm = () => table.row("users", USER_KEY)?.["data_form"];

/** 選んだ書き手で行を書き、書かれた行の版を返す */
async function written(codec: FormChange<z.infer<typeof v2>>["next"], to: "local" | "teams"): Promise<unknown> {
  await writeAtomically(table.db, [putIfAbsent({ table: to, item: rowToCreate(codec, { version: 1, title: "t" }), onConflict: "fail" })]);
  return table.row(to, keyOf())?.["schema_version"];
}
const writeOwn = async (stableReads: number) => written(await ownRowCodec({ db: table.db, stableReads }, USER, CHANGE), "local");

describe("本人だけの行", () => {
  it.each([undefined, "dev"] as const)("チャンネルが %s の人は、番号を上げてから新しい形で書く", async (release_channel) => {
    seedUser(release_channel === undefined ? {} : { release_channel });
    expect(await writeOwn(OLD_STABLE)).toBe(2);
    expect(dataForm()).toBe(FORM);
    expect(table.transactions.map((items) => items[0]?.table)).toEqual(["users", "local"]);
  });

  it("番号がもうその形以上なら、下げも書き直しもせずに新しい形で書く", async () => {
    seedUser({ data_form: FORM + 3 });
    expect(await writeOwn(OLD_STABLE)).toBe(2);
    expect(dataForm()).toBe(FORM + 3);
    expect(table.transactions).toHaveLength(1);
  });

  it("番号を上げる前に読んだ利用者の行では置き換えられず、番号は消えない", async () => {
    seedUser();
    const raw = (await table.db.get("users", USER_KEY, true))!;
    const read = readRow(userCodec, raw);
    if (!read.ok) throw new Error(read.reason);
    await writeOwn(OLD_STABLE);
    const stale = replaceRead({ table: "users", codec: userCodec, read: { ...read, raw }, next: read.row, onConflict: "rebuild" });
    expect((await writeAtomically(table.db, [stale])).ok).toBe(false);
    expect(dataForm()).toBe(FORM);
  });

  it("stable の人の番号は上げず、stable が読める形で書く", async () => {
    seedUser({ release_channel: "stable" });
    expect(await writeOwn(OLD_STABLE)).toBe(1);
    expect(dataForm()).toBeUndefined();
  });

  it("読んでから上げるまでに stable へ替わったら、番号を上げず、stable が読める形で書く", async () => {
    seedUser();
    const { db } = table;
    let switched = false;
    const racing = {
      ...db,
      transactWrite: async (items: Parameters<typeof db.transactWrite>[0]) => {
        if (!switched) {
          switched = true;
          table.seed("users", { ...table.row("users", USER_KEY), release_channel: "stable", version: 2 });
        }
        return await db.transactWrite(items);
      },
    };
    expect(await written(await ownRowCodec({ db: racing, stableReads: OLD_STABLE }, USER, CHANGE), "local")).toBe(1);
    expect(dataForm()).toBeUndefined();
  });

  it("利用者の行が無ければ、stable が読める形で書く", async () => {
    expect(await writeOwn(OLD_STABLE)).toBe(1);
  });

  it.each([["stable が新しい形を読める", NEW_STABLE], ["stable がまだ無い", NO_STABLE]])("%s間は、番号を上げられない人の行にも新しい形で書く", async (_name, stableReads) => {
    seedUser({ release_channel: "stable" });
    expect(await writeOwn(stableReads)).toBe(2);
  });

  it("stable がまだ無い間も、dev の人の番号は上げる", async () => {
    seedUser();
    expect(await writeOwn(NO_STABLE)).toBe(2);
    expect(dataForm()).toBe(FORM);
  });

  it("今のコードが書く番号を超える形は、番号の上げ忘れとして投げる", async () => {
    seedUser();
    await expect(ownRowCodec({ db: table.db, stableReads: NO_STABLE }, USER, { ...CHANGE, form: FORM + 1 })).rejects.toThrow(RangeError);
  });
});

describe("チームで共有する行", () => {
  it.each([
    ["stable が読めない形は書かない", OLD_STABLE, 1],
    ["stable が読める形になったら、新しい形で書く", NEW_STABLE, 2],
    ["stable がまだ無い間は、新しい形で書く", NO_STABLE, 2],
  ])("%s", async (_name, stableReads, version) => {
    expect(await written(sharedRowCodec(CHANGE, stableReads), "teams")).toBe(version);
  });
});
