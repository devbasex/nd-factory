import { writeRow } from "@nd-factory/contracts/row-codec";
import { allowedDomainCodec } from "@nd-factory/contracts/rows/users";
import { describe, expect, it } from "vitest";
import { delegation, human, INC, MEMBER, OWNER, refusal, refusalAtLimit, world } from "./world.ts";

// 許可されたドメイン（#770）の操作。振り分けと本物のハンドラーを偽の表の上で動かす

const setup = () => {
  const w = world();
  return {
    w,
    add: (domain: string, who = human(OWNER)) => w.call(who, "allowed_domains.create", { domain }),
    list: async (who = human(OWNER)) => (await w.read(who, "allowed_domains.list", { limit: 100 })).items.map((row) => row["domain"]),
    remove: (domain: string, who = human(OWNER)) => w.call(who, "allowed_domains.delete", { domain }, false),
  };
};

describe("allowed_domains", () => {
  it("足したドメインは、別の端末のセッションでも同じ一覧に出る", async () => {
    const s = setup();
    expect(await s.add("docs.example.com")).toMatchObject({ ok: true, item: { domain: "docs.example.com" } });
    expect(await s.add("*.example.org")).toMatchObject({ ok: true });
    expect(await s.list({ ...human(OWNER), sessionId: "session-of-phone" } as ReturnType<typeof human>)).toEqual(["*.example.org", "docs.example.com"]);
  });

  it("ほかの利用者の一覧は読めず、消せない", async () => {
    const s = setup();
    await s.add("docs.example.com");
    expect(await s.list(human(MEMBER))).toEqual([]);
    expect(await s.remove("docs.example.com", human(MEMBER))).toEqual(refusal(404, "not_found"));
    await s.add("evil.example.com", human(MEMBER));
    expect(await s.list()).toEqual(["docs.example.com"]);
  });

  it("消すと一覧から無くなり、もう一度足せる", async () => {
    const s = setup();
    await s.add("docs.example.com");
    expect(await s.remove("docs.example.com")).toMatchObject({ ok: true });
    expect(await s.list()).toEqual([]);
    expect(await s.add("docs.example.com")).toMatchObject({ ok: true });
  });

  it("同じドメインを 2 度足しても 1 つのまま", async () => {
    const s = setup();
    const first = await s.add("docs.example.com");
    expect((await s.add("docs.example.com")).item).toEqual(first.item);
    expect(await s.list()).toEqual(["docs.example.com"]);
  });

  it.each([["*.co.jp"], ["*.github.io"]])("だれでも名前を取れる %s は断る", async (domain) => {
    const s = setup();
    expect(await s.add(domain)).toEqual(refusal(400, "domain_too_broad"));
    expect(await s.list()).toEqual([]);
  });

  it.each([["*.com"], ["*"], ["https://example.com"], ["192.0.2.1"], ["example.com:8443"]])("形の違う %s は断る", async (domain) => {
    expect(await setup().add(domain)).toMatchObject(refusal(400, "item_invalid"));
  });

  it("100 件を超えて足せない", async () => {
    const s = setup();
    for (let n = 0; n < 99; n++) s.w.table.seed("users", writeRow(allowedDomainCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, domain: `d${n}.example.com`, created_at: s.w.clock.iso() }));
    expect(await s.add("last.example.com")).toMatchObject({ ok: true });
    expect(await s.add("more.example.com")).toEqual(refusalAtLimit("allowed_domain_limit", { now: 100, limit: 100, unit: "items", reduce: "remove" }));
    expect(await s.list()).toHaveLength(100);
  });

  it("委任（AI のエージェント）は足せず、読むことと消すことはできる", async () => {
    const s = setup();
    await s.add("docs.example.com");
    expect((await s.add("evil.example.com", delegation(OWNER))).reason).not.toBeUndefined();
    expect(await s.list(delegation(OWNER))).toEqual(["docs.example.com"]);
    expect(await s.remove("docs.example.com", delegation(OWNER))).toMatchObject({ ok: true });
  });
});
