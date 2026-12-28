import type { CloudTokens } from "@nd-factory/contracts/machine-endpoint";
import { sealCode } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { type CloudTokenRecord, createCloudTokenKeeper, REFRESH_BEFORE_MS, REFUSED_RETRY_MS, RETRY_MS } from "../src/session-cloud-tokens.ts";

// クラウドの 1 時間の証明の受け取りと入れ替え（docs/nd-factory/detail/secrets.md の「渡し方」）。時計と置き場とサーバーを差し替えて、待たずに確かめる

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const SESSION = { session_id: SES, generation: 1 };
const T0 = Date.parse("2026-12-17T00:00:00.000Z");
const HOUR = 3_600_000;
const tokensUntil = (expiresAtMs: number, token = "acme-cloud-token-1"): CloudTokens => ({ expires_at: new Date(expiresAtMs).toISOString(), aws: { token, role_arn: "arn:aws:iam::123456789012:role/acme-deploy", session_name: SES } });

function setup(restored: readonly CloudTokenRecord[] = []) {
  let at = T0;
  // 置き場の今の中身。null は空にした
  const placed: (string | null)[] = [];
  let placeable = true;
  let changes = 0;
  // 最後に受けた指示の世代。null は覚えていない
  let generation: number | null = null;
  let stopped = false;
  const keeper = createCloudTokenKeeper(
    {
      now: () => at,
      onDue: () => undefined,
      generationOf: () => generation,
      isStopped: async () => stopped,
      place: async (_id, tokens) => {
        if (!placeable) return false;
        placed.push(tokens?.aws?.token ?? null);
        return true;
      },
      onChange: () => {
        changes += 1;
      },
    },
    restored,
  );
  // サーバーの答え。証明・渡さない・送れない
  const issue = (tokens: CloudTokens) => keeper.exchange(async (r) => ({ sealed: await sealCode(r.public_key, JSON.stringify(tokens), "cloud-tokens") }));
  const refuse = () => keeper.exchange(async () => ({ sealed: null }));
  const unreachable = () => keeper.exchange(async () => null);
  return {
    keeper,
    placed,
    issue,
    refuse,
    unreachable,
    advance: (ms: number) => (at += ms),
    now: () => at,
    changes: () => changes,
    instructed: (next: number | null) => {
      generation = next;
    },
    stop: () => {
      stopped = true;
    },
    unplaceable: () => {
      placeable = false;
    },
  };
}

describe("始めるとき", () => {
  it("受け取って置けたら真で解け、期限の 15 分前まで求めない", async () => {
    const w = setup();
    const started = w.keeper.receive(SESSION);
    expect(w.keeper.due()).toBe(true);
    await w.issue(tokensUntil(T0 + HOUR));
    expect([await started, w.placed, w.keeper.due(), w.keeper.records()]).toEqual([true, ["acme-cloud-token-1"], false, [{ ...SESSION, expires_at_ms: T0 + HOUR }]]);
    w.advance(HOUR - REFRESH_BEFORE_MS - 1);
    expect(w.keeper.due()).toBe(false);
    w.advance(1);
    expect(w.keeper.due()).toBe(true);
  });

  it("サーバーが渡さないと決めたら偽で解け、相手から外す", async () => {
    const w = setup();
    const started = w.keeper.receive(SESSION);
    await w.refuse();
    expect([await started, w.keeper.due(), w.keeper.records()]).toEqual([false, false, []]);
  });

  it("送れないか置けなければ 3 回まで試し、それでも駄目なら投げる", async () => {
    const w = setup();
    const started = w.keeper.receive(SESSION).catch(() => "failed");
    await w.unreachable();
    w.unplaceable();
    await w.issue(tokensUntil(T0 + HOUR));
    expect(w.keeper.due()).toBe(true);
    await w.keeper.exchange(async (r) => ({ sealed: await sealCode(r.public_key, "{}", "cloud-tokens") }));
    expect([await started, w.keeper.due(), w.keeper.records()]).toEqual(["failed", false, []]);
  });
});

describe("動いている間", () => {
  async function running() {
    const w = setup();
    const started = w.keeper.receive(SESSION);
    await w.issue(tokensUntil(T0 + HOUR));
    await started;
    w.advance(HOUR - REFRESH_BEFORE_MS);
    return w;
  }

  it("期限の 15 分前に次の証明を受け取って書き替える", async () => {
    const w = await running();
    await w.issue(tokensUntil(w.now() + HOUR, "acme-cloud-token-2"));
    expect([w.placed, w.keeper.due(), w.keeper.records()]).toEqual([["acme-cloud-token-1", "acme-cloud-token-2"], false, [{ ...SESSION, expires_at_ms: w.now() + HOUR }]]);
  });

  it("失敗したら 1 分ごとに試し直し、期限が過ぎたら置き場の証明を空にして、受け取りは続ける", async () => {
    const w = await running();
    await w.unreachable();
    expect(w.keeper.due()).toBe(false);
    w.advance(RETRY_MS);
    expect(w.keeper.due()).toBe(true);
    w.advance(REFRESH_BEFORE_MS);
    await w.unreachable();
    expect([w.placed, w.keeper.records()]).toEqual([["acme-cloud-token-1", null], [{ ...SESSION, expires_at_ms: null }]]);
    expect(w.keeper.due()).toBe(false);
    w.advance(RETRY_MS);
    await w.issue(tokensUntil(w.now() + HOUR, "acme-cloud-token-2"));
    expect(w.placed).toEqual(["acme-cloud-token-1", null, "acme-cloud-token-2"]);
  });

  it("マシンが眠って期限を過ぎていたら、起きた直後に空にしてから受け取る", async () => {
    const w = await running();
    w.advance(3 * HOUR);
    expect(w.keeper.due()).toBe(true);
    await w.issue(tokensUntil(w.now() + HOUR, "acme-cloud-token-2"));
    expect(w.placed).toEqual(["acme-cloud-token-1", null, "acme-cloud-token-2"]);
  });

  it("始めた後の指示で世代が進んだら、今の世代で求めて入れ替え、覚えた世代が消えても続ける（#3040）", async () => {
    const w = await running();
    // サーバーと同じく、今の世代の要求にだけ渡す
    const answer = (current: number, token: string) =>
      w.keeper.exchange(async (r) => ({ sealed: r.generation === current ? await sealCode(r.public_key, JSON.stringify(tokensUntil(w.now() + HOUR, token)), "cloud-tokens") : null }));
    w.instructed(3);
    await answer(3, "acme-cloud-token-2");
    expect([w.placed, w.keeper.records()]).toEqual([["acme-cloud-token-1", "acme-cloud-token-2"], [{ session_id: SES, generation: 3, expires_at_ms: w.now() + HOUR }]]);
    w.instructed(null);
    w.advance(HOUR - REFRESH_BEFORE_MS);
    await answer(3, "acme-cloud-token-3");
    expect(w.placed.at(-1)).toBe("acme-cloud-token-3");
  });

  it("サーバーが渡さないと返したら間を空けて求め直し、期限に空にした後も、渡せるようになったら戻す（#3040）", async () => {
    const w = await running();
    await w.refuse();
    w.advance(REFUSED_RETRY_MS - 1);
    expect(w.keeper.due()).toBe(false);
    w.advance(1);
    expect(w.keeper.due()).toBe(true);
    await w.refuse();
    expect(w.placed).toEqual(["acme-cloud-token-1"]);
    w.advance(REFRESH_BEFORE_MS - REFUSED_RETRY_MS);
    await w.refuse();
    expect([w.placed, w.keeper.records()]).toEqual([["acme-cloud-token-1", null], [{ ...SESSION, expires_at_ms: null }]]);
    w.advance(REFUSED_RETRY_MS);
    await w.issue(tokensUntil(w.now() + HOUR, "acme-cloud-token-2"));
    expect(w.placed).toEqual(["acme-cloud-token-1", null, "acme-cloud-token-2"]);
  });

  it("渡さないと返り、コンテナも止まっていたら、求め直さずに相手から外す（#3040）", async () => {
    const w = await running();
    w.stop();
    await w.refuse();
    w.advance(3 * HOUR);
    expect([w.keeper.records(), w.keeper.due()]).toEqual([[], false]);
  });

  it("止めたセッションは忘れ、待っている間に忘れた答えは置かない", async () => {
    const w = await running();
    await w.keeper.exchange(async () => {
      w.keeper.forget(SES);
      return { sealed: null };
    });
    expect([w.keeper.records(), w.keeper.due()]).toEqual([[], false]);
    expect(w.changes()).toBeGreaterThan(0);
  });
});

it("起こし直した後は、残した相手の入れ替えを続け、期限の分からない相手はすぐに求める", async () => {
  const other = "ses_01890a5d-ac96-774b-bcce-0000000000a2";
  const w = setup([
    { ...SESSION, expires_at_ms: T0 + HOUR },
    { session_id: other, generation: 3, expires_at_ms: null },
  ]);
  const asked: unknown[] = [];
  await w.keeper.exchange(async (r) => {
    asked.push({ session_id: r.session_id, generation: r.generation });
    return { sealed: await sealCode(r.public_key, JSON.stringify(tokensUntil(T0 + HOUR)), "cloud-tokens") };
  });
  expect([asked, w.keeper.due()]).toEqual([[{ session_id: other, generation: 3 }], false]);
  w.advance(HOUR - REFRESH_BEFORE_MS);
  expect(w.keeper.due()).toBe(true);
});

describe("一時停止（#3006）", () => {
  const started = async () => {
    const w = setup();
    const receiving = w.keeper.receive(SESSION);
    await w.issue(tokensUntil(T0 + HOUR));
    await receiving;
    return w;
  };

  it("一時停止の間は、期限が来ても受け取らず、置き場にも触れず、相手を忘れない。外れたらすぐ取り直す", async () => {
    const w = await started();
    w.keeper.follow([SES]);
    w.advance(2 * HOUR);
    expect(w.keeper.due()).toBe(false);
    await w.issue(tokensUntil(w.now() + HOUR, "acme-cloud-token-2"));
    expect(w.placed).toEqual(["acme-cloud-token-1"]);
    expect(w.keeper.records()).toEqual([{ ...SESSION, expires_at_ms: T0 + HOUR }]);

    w.keeper.follow([]);
    expect(w.keeper.due()).toBe(true);
    await w.issue(tokensUntil(w.now() + HOUR, "acme-cloud-token-2"));
    // 期限の過ぎた証明を空にしてから、新しいものを置く
    expect(w.placed).toEqual(["acme-cloud-token-1", null, "acme-cloud-token-2"]);
  });

  it("resume は、期限まで間があってもすぐ取り直す。証明を渡していないセッションでは何もしない", async () => {
    const w = await started();
    w.keeper.follow([SES]);
    w.keeper.resume("ses_01890a5d-ac96-774b-bcce-0000000000b1");
    expect(w.keeper.due()).toBe(false);
    w.keeper.resume(SES);
    expect(w.keeper.due()).toBe(true);
    await w.issue(tokensUntil(w.now() + HOUR, "acme-cloud-token-2"));
    expect(w.placed.at(-1)).toBe("acme-cloud-token-2");
  });

  it("受け取っている間に一時停止したら、置かずに、戻ってから取り直す", async () => {
    const w = await started();
    w.advance(HOUR - REFRESH_BEFORE_MS);
    await w.keeper.exchange(async (r) => {
      w.keeper.follow([SES]);
      return { sealed: await sealCode(r.public_key, JSON.stringify(tokensUntil(w.now() + HOUR, "acme-cloud-token-2")), "cloud-tokens") };
    });
    expect(w.placed).toEqual(["acme-cloud-token-1"]);
    w.keeper.follow([]);
    expect(w.keeper.due()).toBe(true);
  });
});
