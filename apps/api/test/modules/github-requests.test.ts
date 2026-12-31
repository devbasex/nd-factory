import { type GithubAsk, githubRequestsResponse } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { githubRequestCodec, type GithubRequestRow, localSessionCodec, sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import { purgeConversation } from "../../src/modules/local/consultations.ts";
import { GITHUB_OPEN_ASKS_MAX, githubRequestsUpdate, hasGithubRequests } from "../../src/modules/local/github-requests.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { bodyOf, heartbeatBody, newEnv, NOW, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// ミッションのセッションが GitHub へ書く前の、本人への依頼と答え（docs/nd-factory/detail/work-repository.md の「GitHub の仲立ち」）

const ISSUE = { action: "issue", title: "README の手順が古い", body: "使い方のコマンドが動きません。\n\n- 手順 2 の `run` が無い  \n" } as const;
const rid = (n: number): string => `01890a5d-ac96-474b-8cce-${String(n).padStart(12, "0")}`;
const PRIVATE_ASK: GithubAsk = { session_id: SES, request_id: rid(1), repository: "acme/api", repository_id: 7, visibility: "private", publication: null };
const PUBLIC_ASK: GithubAsk = { session_id: SES, request_id: rid(2), repository: "acme/oss-kit", repository_id: 9, visibility: "public", publication: ISSUE };
const READ = { visibility: "public", publication: ISSUE } as const;

const MACHINE = { machine_id: MCH, runtime_version: "2026.1223.0", runtime_features: ["github_check"] };
const OLD_MACHINE = { ...MACHINE, runtime_features: [] };
const OTHER_MCH = `mch_${uuid(0x99)}` as GithubRequestRow["machine_id"];
const NOW_AT = new Date(NOW).toISOString();
const REFUSAL_MACHINE = { ...MACHINE, runtime_features: ["refusal_result"] };
/** 宛先の違う、書き込み先の許可の依頼。id の順に並ぶ */
const asksOf = (count: number, from = 100): GithubAsk[] => Array.from({ length: count }, (_, n) => ({ ...PRIVATE_ASK, request_id: rid(from + n), repository_id: 1000 + from + n }));

const setup = (over: { mission?: boolean } = {}) => {
  const logs: string[] = [];
  const w = world({ logSink: (line) => logs.push(line) });
  w.session({ project_id: PRJ, repository: "acme/ndf-home", consultation: { theme_id: `thm_${uuid(0x71)}`, web: true, ...(over.mission === false ? {} : { mission: true as const }) } });
  w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "organizer-1", name: "", role: "organizer", started_at: new Date(T0).toISOString(), files: {}, next_seq: 1, expire_at: Math.floor(T0 / 1000) + 30 * 86_400 }));
  const audit = (targetIds: Readonly<Record<string, unknown>>) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "local_inputs.create", status: 200, reasons: [], outcome: "ok", targetIds });
  const update = (request: Partial<Parameters<typeof githubRequestsUpdate>[2]> = {}, machine: typeof MACHINE = MACHINE) => githubRequestsUpdate(w.db, machine, { asks: [], results: [], writes: [], ...request }, w.now.ms, { clock: w.clock, audit });
  const list = async (principal = human(OWNER)) => (await w.read(principal, "github_requests.list", { machine_id: MCH, session_id: SES })).items;
  const answer = (n: number, decision: "allow" | "deny" | "posted" | "not_posted", read: object | null = null, principal = human(OWNER)) => w.read(principal, "github_requests.answer", { machine_id: MCH, session_id: SES, request_id: rid(n), decision, read });
  const dismiss = (n: number, principal = human(OWNER)) => w.read(principal, "github_requests.dismiss", { machine_id: MCH, session_id: SES, request_id: rid(n) });
  const told = () => w.table.rows("local" as never).filter((row) => (row as Record<string, unknown>)["origin"] === "github_request").map((row) => String((row as Record<string, unknown>)["answers"]));
  const audits = () => w.table.rows("audit" as never) as Record<string, unknown>[];
  return { ...w, logs, update, list, answer, dismiss, told, audits };
};

describe("書き込み先の許可", () => {
  it("仲立ちが頼む → 本人が許す → 許可が仲立ちへ渡り、会話へ知らせる。許すまでは渡らない", async () => {
    const at = setup();
    expect(await at.update({ asks: [PRIVATE_ASK] })).toEqual({ grants: [], publications: [] });
    expect(await at.list()).toMatchObject([{ request_id: rid(1), repository: "acme/api", visibility: "private", publication: null, state: "asked" }]);
    expect(await hasGithubRequests(at.db, MACHINE, at.now.ms)).toBe(false);

    expect(await at.answer(1, "allow")).toMatchObject({ ok: true, item: { state: "allowed" } });
    expect(await hasGithubRequests(at.db, MACHINE, at.now.ms)).toBe(true);
    expect(await at.update()).toEqual({ grants: [{ session_id: SES, repository_id: 7 }], publications: [] });
    expect(at.told()).toHaveLength(1);
    expect(at.told()[0]).toContain("acme/api");
    expect(await hasGithubRequests(at.db, MACHINE, at.now.ms)).toBe(false);
  });

  it("許可を取り消すと、次の受け渡しから許可が無くなる。同じ答えの押し直しは何も変えない", async () => {
    const at = setup();
    await at.update({ asks: [PRIVATE_ASK] });
    await at.answer(1, "allow");
    await at.update();
    expect(await at.answer(1, "allow")).toMatchObject({ ok: true });
    expect(await hasGithubRequests(at.db, MACHINE, at.now.ms)).toBe(false);
    expect(await at.answer(1, "deny")).toMatchObject({ ok: true, item: { state: "denied" } });
    expect(await at.update()).toEqual({ grants: [], publications: [] });
  });

  it("許可は 7 日で切れ、セッションの削除で消える", async () => {
    const at = setup();
    await at.update({ asks: [PRIVATE_ASK] });
    await at.answer(1, "allow");
    await purgeConversation(at.db, MCH, `ses_${uuid(0x99)}`);
    expect((await at.update()).grants).toHaveLength(1);
    at.now.ms += 7 * 86_400_000;
    expect((await at.update()).grants).toEqual([]);

    const deleted = setup();
    await deleted.update({ asks: [PRIVATE_ASK] });
    await deleted.answer(1, "allow");
    await purgeConversation(deleted.db, MCH, SES);
    expect((await deleted.update()).grants).toEqual([]);
  });

  it("同じ頼みは重ねず、断った後も頼み直させない。待てる依頼の数にも上限がある", async () => {
    const at = setup();
    await at.update({ asks: [PRIVATE_ASK, { ...PRIVATE_ASK, request_id: rid(5) }] });
    await at.answer(1, "deny");
    await at.update({ asks: [{ ...PRIVATE_ASK, request_id: rid(6) }] });
    expect(await at.list()).toHaveLength(1);
    const many = Array.from({ length: GITHUB_OPEN_ASKS_MAX + 3 }, (_, n) => ({ ...PRIVATE_ASK, request_id: rid(100 + n), repository_id: 1000 + n }));
    for (const ask of many) await at.update({ asks: [ask] });
    expect((await at.list()).filter((row) => row["state"] === "asked")).toHaveLength(GITHUB_OPEN_ASKS_MAX);
  });

  it("ミッションでないセッションの依頼・private なのに文の依頼・公開なのに許可の依頼は受けない", async () => {
    const other = setup({ mission: false });
    await other.update({ asks: [PRIVATE_ASK] });
    expect(await other.list()).toEqual([]);
    const at = setup();
    await at.update({ asks: [{ ...PUBLIC_ASK, visibility: "private" }, { ...PRIVATE_ASK, visibility: "public" }, { ...PRIVATE_ASK, request_id: rid(3), visibility: "internal" }] });
    expect(await at.list()).toEqual([]);
  });
});

describe("受けなかった依頼と待たせている依頼の返し（#3828）", () => {
  const refused = (n: number, reason: string, next: string) => ({ session_id: SES, request_id: rid(n), result: "refused", reason, next });
  const held = (n: number, now: number) => ({ session_id: SES, request_id: rid(n), result: "held", reason: "github_asks_full", next: "unblock", detail: { now, limit: 20, unit: "items" } });

  it("断った依頼ごとに、理由と次にすることを返す。受けた依頼は載せない", async () => {
    const at = setup();
    const reply = await at.update({ asks: [PRIVATE_ASK, { ...PRIVATE_ASK, request_id: rid(5) }, { ...PUBLIC_ASK, visibility: "private" }, { ...PRIVATE_ASK, request_id: rid(3), repository_id: 8, visibility: "public" }] }, REFUSAL_MACHINE);
    expect(reply.ask_results).toEqual([refused(5, "github_already_asked", "none"), refused(2, "github_visibility_mismatch", "fix"), refused(3, "github_visibility_mismatch", "fix")]);
    expect(githubRequestsResponse.safeParse({ ...reply, request_interval_seconds: 60 }).success).toBe(true);
    const other = setup({ mission: false });
    expect((await other.update({ asks: [PRIVATE_ASK] }, REFUSAL_MACHINE)).ask_results).toEqual([refused(1, "github_session_closed", "none")]);
  });

  it("応答が届かずに同じ依頼を送り直しても、断ったことにしない", async () => {
    const at = setup();
    await at.update({ asks: [PRIVATE_ASK] }, REFUSAL_MACHINE);
    expect(await at.update({ asks: [PRIVATE_ASK] }, REFUSAL_MACHINE)).toEqual({ grants: [], publications: [] });
    expect(await at.list()).toHaveLength(1);
  });

  it.each(["allow", "deny"] as const)("21 件目は待たせ、本人が 1 件に答えると（%s）、送り直さなくても答えられる", async (decision) => {
    const at = setup();
    const asks = asksOf(21);
    for (const ask of asks.slice(0, 20)) expect(await at.update({ asks: [ask] }, REFUSAL_MACHINE)).not.toHaveProperty("ask_results");
    at.now.ms += 1000;
    expect((await at.update({ asks: asks.slice(20) }, REFUSAL_MACHINE)).ask_results).toEqual([held(120, 21)]);
    // 送り直しても、待たせているまま
    expect((await at.update({ asks: asks.slice(20) }, REFUSAL_MACHINE)).ask_results).toEqual([held(120, 21)]);
    expect((await at.list()).map((row) => row["request_id"])).not.toContain(rid(120));
    expect(await at.answer(120, "allow")).toMatchObject(refusal(409, "state_mismatch"));

    expect(await at.answer(107, decision)).toMatchObject({ ok: true });
    expect((await at.list()).filter((row) => row["state"] === "asked").map((row) => row["request_id"])).toContain(rid(120));
    expect(await at.answer(120, "allow")).toMatchObject({ ok: true, item: { state: "allowed" } });
  });

  it("1 回の要求の途中で上限に達すると、超えた分だけを待たせる", async () => {
    const at = setup();
    for (const ask of asksOf(18)) await at.update({ asks: [ask] }, REFUSAL_MACHINE);
    expect((await at.update({ asks: asksOf(4, 200) }, REFUSAL_MACHINE)).ask_results).toEqual([held(202, 22), held(203, 22)]);
    expect(await at.list()).toHaveLength(20);
  });

  it("新しい形を読める印を知らせない版には、断っても待たせても、今と同じ項目だけを返す", async () => {
    const at = setup();
    for (const ask of asksOf(20)) await at.update({ asks: [ask] }, OLD_MACHINE);
    at.now.ms += 1000;
    const reply = await at.update({ asks: [...asksOf(1, 120), { ...asksOf(1)[0]!, request_id: rid(300) }, { ...PUBLIC_ASK, visibility: "private" }] }, OLD_MACHINE);
    expect(reply).toEqual({ grants: [], publications: [] });
    // 待たせている依頼は、前の版のものも空けば答えられる
    await at.answer(100, "deny");
    expect((await at.list()).map((row) => row["request_id"])).toContain(rid(120));
  });

  it("HTTP: ほかの人のマシンのセッションを宛てると、同じ依頼・上限・公開の範囲の食い違いのどれがあっても、無いセッションと同じ応答になる", async () => {
    const container = { schema_version: 1 as const, version: 1, incarnation: INC, session_id: SES, project_id: PRJ, team_id: TEAM, repository: "acme/ndf-home", branch: null, state: "running" as const, step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, consultation: { theme_id: `thm_${uuid(0x71)}`, web: true, mission: true as const }, created_at: NOW_AT, updated_at: NOW_AT };
    /** machineId のマシンに、上限まで依頼を積んだセッションを置いてから、自分のマシンの経路で頼む。null なら何も置かない */
    const reply = async (machineId: GithubRequestRow["machine_id"] | null, ask: GithubAsk) => {
      const e = await newEnv();
      const features = "refusal_result";
      const first = await send(e, { body: heartbeatBody({}, e.key), features });
      // ハートビートは、知らせに無いコンテナを止まったことにするので、その後に置く
      if (machineId !== null) {
        e.table.seed("local", writeRow(sessionContainerCodec, { ...container, machine_id: machineId }));
        for (const asked of asksOf(20)) e.table.seed("local", writeRow(githubRequestCodec, { ...asked, schema_version: 1, version: 1, incarnation: INC, machine_id: machineId, state: "asked", delivered: false, url: null, problem: null, created_at: NOW_AT, updated_at: NOW_AT, expire_at: Math.floor(NOW / 1000) + 86_400 }));
      }
      const response = await send(e, { path: "/v1/machine/github_requests/update", body: { asks: [ask], results: [], writes: [] }, token: bodyOf(first)["token"] as string, nonce: serverNonceOf(first), features });
      return { status: response.statusCode, body: response.body };
    };
    const cases = [
      ["github_already_asked", { ...asksOf(1)[0]!, request_id: rid(300) }],
      ["github_asks_full", { ...PRIVATE_ASK, request_id: rid(300) }],
      ["github_visibility_mismatch", { ...PRIVATE_ASK, request_id: rid(300), visibility: "public" }],
    ] as const;
    for (const [reason, ask] of cases) {
      // 自分のセッションなら理由が返る（置いた行が効いている）
      expect((await reply(MCH, ask)).body).toContain(reason);
      const missing = await reply(null, ask);
      expect(JSON.parse(missing.body)).toMatchObject({ grants: [], publications: [], ask_results: [refused(300, "not_found", "none")] });
      expect(await reply(OTHER_MCH, ask)).toEqual(missing);
    }
  });
});

describe("公開の宛先へ出す文（I39）", () => {
  it("本人が読んで送った文だけが、1 文字も変わらずに、1 回だけマシンへ渡る", async () => {
    const at = setup();
    await at.update({ asks: [PUBLIC_ASK] });
    const edited = { ...ISSUE, body: `${ISSUE.body}\r\n\t直した行 \u3000` };
    expect(await at.answer(2, "allow", { ...READ, publication: edited })).toMatchObject({ ok: true, item: { publication: edited } });
    const handed = await at.update();
    expect(handed).toEqual({ grants: [], publications: [{ session_id: SES, request_id: rid(2), repository: "acme/oss-kit", repository_id: 9, visibility: "public", publication: edited }] });
    // 応答が届かなくても、もう一度は渡さない
    expect((await at.update()).publications).toEqual([]);

    await at.update({ results: [{ session_id: SES, request_id: rid(2), url: "https://github.com/acme/oss-kit/issues/12", problem: null }] });
    expect(await at.list()).toMatchObject([{ state: "sent", url: "https://github.com/acme/oss-kit/issues/12" }]);
    expect(at.told()).toHaveLength(1);
    expect(at.told()[0]).toContain("https://github.com/acme/oss-kit/issues/12");
  });

  it("読んだ印の無い確定・公開の範囲の違う確定・宛先を替えた確定は断り、何も渡さない", async () => {
    const at = setup();
    await at.update({ asks: [PUBLIC_ASK] });
    for (const read of [null, { ...READ, visibility: "internal" }, { ...READ, publication: { action: "comment", number: 3, body: "x" } }]) expect(await at.answer(2, "allow", read)).toEqual(refusal(409, "read_changed"));
    expect((await at.update()).publications).toEqual([]);
  });

  it("ndf-home の名前か、秘密の形の文字があれば断る", async () => {
    const at = setup();
    await at.update({ asks: [PUBLIC_ASK] });
    for (const body of ["元の文書は acme/ndf-home にあります", `鍵は ghp_${"a".repeat(36)} です`]) {
      expect(await at.answer(2, "allow", { ...READ, publication: { ...ISSUE, body } })).toEqual(refusal(409, "publication_blocked"));
    }
    expect((await at.update()).publications).toEqual([]);
  });

  it("断った文は渡さず、会話へ断られたと知らせる。渡した後の文には答え直せない", async () => {
    const at = setup();
    await at.update({ asks: [PUBLIC_ASK] });
    await at.answer(2, "deny");
    expect((await at.update()).publications).toEqual([]);
    expect(at.told()).toHaveLength(1);

    await at.update({ asks: [{ ...PUBLIC_ASK, request_id: rid(3), publication: { ...ISSUE, title: "別の題" } }] });
    await at.answer(3, "allow", { ...READ, publication: { ...ISSUE, title: "別の題" } });
    await at.update();
    expect(await at.answer(3, "deny")).toEqual(refusal(409, "state_mismatch"));
  });

  it("結果が 10 分届かなければ、出せたか分からないと見せ、送り直さない", async () => {
    const at = setup();
    await at.update({ asks: [PUBLIC_ASK] });
    await at.answer(2, "allow", READ);
    await at.update();
    at.now.ms += 10 * 60_000;
    expect(await at.list()).toMatchObject([{ state: "failed", problem: "unknown" }]);
    expect((await at.update()).publications).toEqual([]);
  });
});

describe("結果の届かない文", () => {
  const RESULT = { session_id: SES, request_id: rid(2) } as const;
  const URL_12 = "https://github.com/acme/oss-kit/issues/12";
  /** 文を渡した後、結果が届かないまま ms が過ぎた */
  const lost = async (ms: number) => {
    const at = setup();
    await at.update({ asks: [PUBLIC_ASK] });
    await at.answer(2, "allow", READ);
    await at.update();
    const since = new Date(at.now.ms).toISOString();
    at.now.ms += ms;
    return { ...at, since };
  };

  it("1 分たつと、渡した時刻を添えて GitHub で探させる。出し直しはさせず、見つかれば「出しました」とリンクに変わる", async () => {
    const at = await lost(59_999);
    expect(await hasGithubRequests(at.db, MACHINE, at.now.ms)).toBe(false);
    at.now.ms += 1;
    expect(await hasGithubRequests(at.db, MACHINE, at.now.ms)).toBe(true);
    const handed = await at.update();
    expect(handed.publications).toEqual([]);
    expect(handed.checks).toEqual([{ ...PUBLIC_ASK, since: at.since }]);
    expect(await at.update({ results: [{ ...RESULT, url: URL_12, problem: null }] })).toEqual({ grants: [], publications: [] });
    expect(await at.list()).toMatchObject([{ state: "sent", url: URL_12, problem: null }]);
  });

  it("探す依頼を読めない版の nd ランタイムには渡さない", async () => {
    const at = await lost(60_000);
    expect(await hasGithubRequests(at.db, OLD_MACHINE, at.now.ms)).toBe(false);
    expect(await at.update({}, OLD_MACHINE)).toEqual({ grants: [], publications: [] });
  });

  it("見つからなければ本人が確かめるまで待ち、AI の頼み直しも受けない。「出ていなかった」の後も、もう一度確定するまで出さない", async () => {
    const at = await lost(60_000);
    await at.update({ results: [{ ...RESULT, url: null, problem: "unknown" }] });
    expect(await at.list()).toMatchObject([{ state: "failed", problem: "unknown" }]);
    expect(await at.answer(2, "allow", READ)).toEqual(refusal(409, "state_mismatch"));
    expect(await at.update({ asks: [{ ...PUBLIC_ASK, request_id: rid(3) }] })).toEqual({ grants: [], publications: [] });
    expect(await at.list()).toHaveLength(1);

    expect(await at.answer(2, "not_posted")).toMatchObject({ ok: true, item: { state: "asked", problem: null, publication: ISSUE } });
    expect(await at.update()).toEqual({ grants: [], publications: [] });
    await at.answer(2, "allow", READ);
    expect((await at.update()).publications).toEqual([PUBLIC_ASK]);
  });

  it("「出ていた」は「出しました」にして会話へ知らせ、もう探させない。結果が 10 分届かない文にも答えられる", async () => {
    const at = await lost(10 * 60_000);
    expect(await at.answer(2, "posted")).toMatchObject({ ok: true, item: { state: "sent", problem: null } });
    expect(await at.update()).toEqual({ grants: [], publications: [] });
    expect(at.told()).toHaveLength(1);
    expect(await at.answer(2, "posted")).toMatchObject({ ok: true });
    expect(await hasGithubRequests(at.db, MACHINE, at.now.ms)).toBe(false);
  });

  it("出せたか分からない文のほかには、確かめた答えを受けない。委任も答えられない", async () => {
    const at = setup();
    await at.update({ asks: [PRIVATE_ASK, PUBLIC_ASK] });
    for (const decision of ["posted", "not_posted"] as const) {
      expect(await at.answer(1, decision)).toEqual(refusal(409, "state_mismatch"));
      expect(await at.answer(2, decision)).toEqual(refusal(409, "state_mismatch"));
    }
    const unknown = await lost(10 * 60_000);
    expect(await unknown.answer(2, "not_posted", null, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
  });
});

describe("出せなかった行を閉じる（#2044）", () => {
  const sentOut = async () => {
    const at = setup();
    await at.update({ asks: [PUBLIC_ASK] });
    await at.answer(2, "allow", READ);
    await at.update();
    return at;
  };

  it("出せなかった文を閉じると印が付き、一覧には残る。期限も更新の時刻も変わらず、押し直しは何も変えない", async () => {
    const at = await sentOut();
    await at.update({ results: [{ session_id: SES, request_id: rid(2), url: null, problem: "failed" }] });
    const [before] = await at.list();
    expect(before).toMatchObject({ state: "failed", dismissed: false });
    at.now.ms += 86_400_000;
    expect(await at.dismiss(2)).toMatchObject({ ok: true, item: { dismissed: true } });
    expect(await at.dismiss(2)).toMatchObject({ ok: true, item: { dismissed: true } });
    expect(await at.list()).toEqual([{ ...before, dismissed: true }]);
    at.now.ms += 6 * 86_400_000;
    expect(await at.list()).toEqual([]);
  });

  it("出せたか分からない文も閉じられ、送信中に戻らない", async () => {
    const at = await sentOut();
    at.now.ms += 10 * 60_000;
    expect(await at.dismiss(2)).toMatchObject({ ok: true, item: { state: "failed", problem: "unknown", dismissed: true } });
    expect(await at.list()).toMatchObject([{ state: "failed", problem: "unknown", dismissed: true }]);
  });

  it("閉じた後に「出ていなかった」を選ぶと印が外れ、もう一度出せなかったときは閉じていない行に戻る", async () => {
    const at = await sentOut();
    await at.update({ results: [{ session_id: SES, request_id: rid(2), url: null, problem: "unknown" }] });
    await at.dismiss(2);
    expect(await at.answer(2, "not_posted")).toMatchObject({ ok: true, item: { state: "asked", dismissed: false } });
    await at.answer(2, "allow", READ);
    await at.update();
    await at.update({ results: [{ session_id: SES, request_id: rid(2), url: null, problem: "failed" }] });
    expect(await at.list()).toMatchObject([{ state: "failed", problem: "failed", dismissed: false }]);
  });

  it("答えを待つもの・送信中のもの・効いている許可は閉じられない", async () => {
    const at = await sentOut();
    await at.update({ asks: [PRIVATE_ASK] });
    expect(await at.dismiss(1)).toEqual(refusal(409, "state_mismatch"));
    expect(await at.dismiss(2)).toEqual(refusal(409, "state_mismatch"));
    await at.answer(1, "allow");
    expect(await at.dismiss(1)).toEqual(refusal(409, "state_mismatch"));
  });

  it("ほかの人は 404、委任は人に限る操作として断られる", async () => {
    const at = await sentOut();
    await at.update({ results: [{ session_id: SES, request_id: rid(2), url: null, problem: "failed" }] });
    expect(await at.dismiss(2, human(MEMBER))).toEqual(refusal(404, "not_found"));
    expect(await at.dismiss(2, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await at.list()).toMatchObject([{ dismissed: false }]);
  });
});

describe("本人だけ（I36・I39）", () => {
  it("ほかの人は 404、委任は人に限る操作として断られ、マシンの経路からは答えられない", async () => {
    const at = setup();
    await at.update({ asks: [PRIVATE_ASK, PUBLIC_ASK] });
    expect(await at.answer(1, "allow", null, human(MEMBER))).toEqual(refusal(404, "not_found"));
    expect(await at.list(human(MEMBER))).toEqual([]);
    expect(await at.answer(1, "allow", null, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await at.answer(2, "allow", READ, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    // 結果の知らせで、答えていない依頼を進められない
    await at.update({ results: [{ session_id: SES, request_id: rid(2), url: null, problem: null }] });
    expect((await at.list()).map((row) => row["state"])).toEqual(["asked", "asked"]);
    expect(await at.update()).toEqual({ grants: [], publications: [] });
  });
});

describe("記録（宛先の ID・種類・結果だけ）", () => {
  it("答えと書き込みが操作の記録に残り、文と宛先の名前は記録にもログにも出ない", async () => {
    const at = setup();
    await at.update({ asks: [PRIVATE_ASK, PUBLIC_ASK] });
    await at.answer(1, "allow");
    await at.answer(2, "allow", READ);
    await at.update();
    const kept = at.audits().map((row) => row["github"]).filter((value) => value !== undefined);
    expect(kept).toEqual([
      { repository_id: 7, kind: "grant", outcome: "allowed" },
      { repository_id: 9, kind: "publication", outcome: "allowed" },
    ]);
    const written = JSON.stringify([at.audits(), at.logs]);
    for (const text of ["acme/api", "acme/oss-kit", ISSUE.title, "使い方のコマンド"]) expect(written).not.toContain(text);
  });

  it("HTTP: 仲立ちが扱った書き込みを、1 件ずつ記録に残す。形の違う要求は 400 で断る", async () => {
    const e = await newEnv();
    const first = await send(e, { body: heartbeatBody({}, e.key) });
    const token = bodyOf(first)["token"] as string;
    const writes = [
      { session_id: SES, repository_id: 7, kind: "push", outcome: "done" },
      { session_id: SES, repository_id: null, kind: "other", outcome: "refused" },
    ];
    const path = "/v1/machine/github_requests/update";
    const ok = await send(e, { path, body: { asks: [], results: [], writes }, token, nonce: serverNonceOf(first) });
    expect([ok.statusCode, bodyOf(ok)["grants"], bodyOf(ok)["publications"]]).toEqual([200, [], []]);
    const rows = e.table.rows("audit").filter((row) => row["operation"] === "machine.github_requests.update" && row["github"] !== undefined);
    expect(rows.map((row) => row["github"])).toEqual(writes.map(({ session_id: _session, ...github }) => github));
    expect(rows.every((row) => (row["target_ids"] as string[]).includes(SES))).toBe(true);
    const invalid = await send(e, { path, body: { asks: [], results: [], writes: [{ ...writes[0], repository: "acme/api" }] }, token, nonce: serverNonceOf(ok) });
    expect(invalid.statusCode).toBe(400);
  });
});
