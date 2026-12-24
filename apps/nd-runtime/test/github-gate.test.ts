import { connect, type ClientHttp2Session } from "node:http2";
import { Duplex, PassThrough } from "node:stream";
import type { GithubCheck, GithubSend, GithubWrite } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, describe, expect, it } from "vitest";
import type { EditorExec } from "../src/editor.ts";
import { createGithubGate, GATE_WRITES_MAX, type GateCall, type GithubGateDeps } from "../src/github-gate.ts";
import { createGithubLinks, gateExecArgs } from "../src/github-links.ts";

// GitHub の仲立ちの、宛先の確かめ・記録・結果の扱い（docs/nd-factory/detail/work-repository.md の「GitHub の仲立ち」）。本物の git と gh で通すのは github-gate.integration.test.ts

const SES = "ses_01890a5d-ac96-774b-bcce-000000000001" as const;
const SESSION = { sessionId: SES, home: "acme/ndf-home" };
const REPOS: Record<string, object> = {
  "/repos/acme/ndf-home": { id: 1, full_name: "acme/ndf-home", private: true, visibility: "private", default_branch: "main" },
  "/repos/acme/api": { id: 7, full_name: "acme/api", private: true, visibility: "private", default_branch: "main" },
  "/repositories/9": { id: 9, full_name: "acme/oss-kit", private: false, visibility: "public", default_branch: "main" },
};
const SEND: GithubSend = { session_id: SES, request_id: "01890a5d-ac96-474b-8cce-000000000002", repository: "acme/oss-kit", repository_id: 9, visibility: "public", publication: { action: "comment", number: 3, body: "はい" } };
const NOTHING = { asks: [], results: [], writes: [] };
const post = (path: string, body: object = { title: "a", body: "b" }): GateCall => ({ method: "POST", host: "api.github.com", path, headers: { "content-type": "application/json", authorization: "token x", "x-http-method-override": "DELETE" }, body: Buffer.from(JSON.stringify(body)) });

const setup = async (over: Partial<GithubGateDeps> & { onPost?: () => Response | Promise<Response>; onList?: (url: URL) => Response | Promise<Response> } = {}) => {
  const calls: { method: string; path: string; headers: Headers; body: unknown }[] = [];
  let saved: readonly GithubWrite[] = [];
  let reads = 0;
  const clock = { ms: 0 };
  const github: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const { pathname } = url;
    calls.push({ method: init?.method ?? "GET", path: pathname, headers: new Headers(init?.headers), body: init?.body == null ? null : (JSON.parse(Buffer.from(init.body as Uint8Array).toString("utf8")) as unknown) });
    if (init?.method === "POST") return await (over.onPost?.() ?? new Response(JSON.stringify({ html_url: "https://github.com/acme/api/issues/9" }), { status: 201 }));
    if (over.onList !== undefined && pathname.startsWith("/repos/acme/oss-kit/")) return await over.onList(url);
    const found = REPOS[pathname];
    return new Response(JSON.stringify(found ?? {}), { status: found === undefined ? 404 : 200 });
  };
  const logs: unknown[] = [];
  const gate = await createGithubGate({
    fetch: github,
    readToken: async () => ((reads += 1), "example-login"),
    now: () => clock.ms,
    store: { load: async () => saved, save: async (writes) => void (saved = writes) },
    onDue: () => undefined,
    log: (kind, fields) => logs.push([kind, fields]),
    ...over,
  });
  return { gate, calls, clock, logs, posts: () => calls.filter((call) => call.method === "POST"), saved: () => saved, reads: () => reads };
};

describe("宛先と記録", () => {
  it("通した書き込みの結果を、応答を返す前に状態ディレクトリへ残し、送り終えたら消す", async () => {
    const at = await setup();
    expect((await at.gate.handle(SESSION, post("/repos/acme/ndf-home/issues"))).status).toBe(201);
    expect(at.saved()).toEqual([{ session_id: SES, repository_id: 1, kind: "issue", outcome: "done" }]);
    const next = at.gate.next()!;
    await at.gate.settle(next, { grants: [], publications: [] });
    expect([at.saved(), at.gate.next()]).toEqual([[], null]);
  });

  it("本人の名前を読めなければ、担当者を付けずに Issue を出す（#2235）", async () => {
    const at = await setup();
    await at.gate.settle(NOTHING, { grants: [], publications: [{ ...SEND, publication: { action: "issue", title: "a", body: "b" } }] });
    expect(at.posts().map((call) => call.body)).toEqual([{ title: "a", body: "b" }]);
  });

  it("前に動いていたときの、送り終えていない記録を引き継ぐ", async () => {
    const left = [{ session_id: SES, repository_id: 7, kind: "push", outcome: "done" }];
    const at = await setup({ store: { load: async () => left, save: async () => undefined } });
    expect(at.gate.next()?.writes).toEqual(left);
  });

  it("記録を送れずに溜まったら、記録に残せない書き込みを通さない", async () => {
    const full = Array.from({ length: GATE_WRITES_MAX }, () => ({ session_id: SES, repository_id: 1, kind: "push", outcome: "done" }));
    const at = await setup({ store: { load: async () => full, save: async () => undefined } });
    expect((await at.gate.handle(SESSION, post("/repos/acme/ndf-home/issues"))).status).toBe(503);
    expect(at.calls).toEqual([]);
  });

  it("コンテナの付けた Authorization と方法の上書きを GitHub へ渡さない", async () => {
    const at = await setup();
    await at.gate.handle(SESSION, post("/repos/acme/ndf-home/issues"));
    expect(at.posts()[0]?.headers.get("authorization")).toBe("Bearer example-login");
    expect(at.posts()[0]?.headers.get("x-http-method-override")).toBeNull();
  });

  it("同じ書き込みを何度断られても、依頼は 1 つにまとめる。許可はそのセッションだけに効く", async () => {
    const at = await setup();
    for (let n = 0; n < 3; n += 1) expect((await at.gate.handle(SESSION, post("/repos/acme/api/issues"))).status).toBe(403);
    const next = at.gate.next()!;
    expect(next.asks).toHaveLength(1);
    await at.gate.settle(next, { grants: [{ session_id: SES, repository_id: 7 }], publications: [] });
    expect((await at.gate.handle(SESSION, post("/repos/acme/api/issues"))).status).toBe(201);
    expect((await at.gate.handle({ ...SESSION, sessionId: SES.replace(/1$/, "2") }, post("/repos/acme/api/issues"))).status).toBe(403);
  });

  it("GitHub に届かなければ、書き込みを送り直さずに failed と残す", async () => {
    const at = await setup({ onPost: () => Promise.reject(new TypeError("fetch failed")) });
    expect((await at.gate.handle(SESSION, post("/repos/acme/ndf-home/issues"))).status).toBe(502);
    expect(at.posts()).toHaveLength(1);
    expect(at.saved()).toMatchObject([{ outcome: "failed" }]);
  });
});

describe("GitHub のログイン", () => {
  it("10 分は持ち、過ぎるか GitHub に拒まれたら読み直す", async () => {
    const at = await setup({ onPost: () => new Response("{}", { status: 401 }) });
    const read = { ...post("/repos/acme/api"), method: "GET", body: Buffer.alloc(0) };
    await at.gate.handle(SESSION, read);
    await at.gate.handle(SESSION, read);
    expect(at.reads()).toBe(1);
    at.clock.ms = 10 * 60_000;
    await at.gate.handle(SESSION, read);
    expect(at.reads()).toBe(2);
    await at.gate.handle(SESSION, post("/repos/acme/ndf-home/issues"));
    await at.gate.handle(SESSION, read);
    expect(at.reads()).toBe(3);
  });

  it("読めなければ GitHub を呼ばずに 401 を返す", async () => {
    const at = await setup({ readToken: async () => null });
    expect((await at.gate.handle(SESSION, post("/repos/acme/api/issues"))).status).toBe(401);
    expect((await at.gate.handle(SESSION, { ...post("/repos/acme/api"), method: "GET" })).status).toBe(401);
    expect(at.calls).toEqual([]);
  });
});

describe("公開の文の結果", () => {
  it.each([
    ["GitHub が拒んだ", () => new Response("{}", { status: 422 }), "failed"],
  ] as const)("%s ときは %s にし、送り直さない", async (_name, onPost, problem) => {
    const at = await setup({ onPost });
    await at.gate.settle(NOTHING, { grants: [], publications: [SEND] });
    expect(at.gate.next()?.results).toEqual([{ session_id: SES, request_id: SEND.request_id, url: null, problem }]);
    expect(at.posts()).toHaveLength(1);
  });

  it.each([
    ["GitHub の側で失敗した", () => new Response("{}", { status: 502 })],
    ["途中で切れた", () => Promise.reject(new TypeError("fetch failed"))],
  ] as const)("%s ときは、出たかもしれないので結果を決めず、送り直さない", async (_name, onPost) => {
    const at = await setup({ onPost });
    await at.gate.settle(NOTHING, { grants: [], publications: [SEND] });
    expect(at.gate.next()).toMatchObject({ results: [], writes: [{ kind: "publication", outcome: "failed" }] });
    expect(at.posts()).toHaveLength(1);
  });
});

describe("結果の届かない文を GitHub で探す", () => {
  const SINCE = "2026-01-03T00:00:10.500Z";
  const ISSUE: GithubCheck = { ...SEND, publication: { action: "issue", title: "手順が古い", body: "動きません。\n\n- 手順 2" }, since: SINCE };
  const COMMENT: GithubCheck = { ...SEND, since: SINCE };
  const URL_12 = "https://github.com/acme/oss-kit/issues/12";
  const posted = (over: object = {}) => ({ html_url: URL_12, title: "手順が古い", body: "動きません。\r\n\r\n- 手順 2\r\n", created_at: "2026-01-03T00:00:10Z", ...over });
  const look = async (one: GithubCheck, onList: (url: URL) => Response | Promise<Response>) => {
    const at = await setup({ onList });
    await at.gate.settle(NOTHING, { grants: [], publications: [], checks: [one] });
    return { ...at, results: at.gate.next()?.results };
  };
  const listed = (...rows: object[]) => () => new Response(JSON.stringify(rows));

  it("渡した後に、同じ題と本文で出た Issue が 1 件だけなら、出したことにしてその URL を返す", async () => {
    const at = await look(ISSUE, listed(posted(), posted({ html_url: `${URL_12}0`, title: "別の題" }), posted({ html_url: `${URL_12}1`, created_at: "2026-01-02T00:00:00Z" }), posted({ html_url: `${URL_12}2`, pull_request: {} })));
    expect(at.results).toEqual([{ session_id: SES, request_id: SEND.request_id, url: URL_12, problem: null }]);
    expect(at.posts()).toEqual([]);
  });

  it("コメントは、宛先の番号のコメントから探す", async () => {
    const url = `${URL_12}#issuecomment-5`;
    const paths: string[] = [];
    const at = await look(COMMENT, ({ pathname }) => (paths.push(pathname), listed({ html_url: url, body: "はい", created_at: "2026-01-03T00:00:11Z" })()));
    expect(paths).toEqual(["/repos/acme/oss-kit/issues/3/comments"]);
    expect(at.results).toMatchObject([{ url, problem: null }]);
  });

  it.each([
    ["無い", listed()],
    ["2 件ある", listed(posted(), posted({ html_url: `${URL_12}0` }))],
    ["1 ページに収まらない", listed(posted(), ...Array.from({ length: 99 }, () => posted({ title: "別の題" })))],
    ["GitHub が断る", () => new Response("{}", { status: 403 })],
    ["GitHub に届かない", () => Promise.reject(new TypeError("fetch failed"))],
  ] as const)("%s ときは、本人に確かめてもらう unknown にし、出し直さない", async (_name, onList) => {
    const at = await look(ISSUE, onList);
    expect(at.results).toEqual([{ session_id: SES, request_id: SEND.request_id, url: null, problem: "unknown" }]);
    expect(at.posts()).toEqual([]);
  });

  it("探すときに見えたほかの Issue の中身を、結果にも記録にもログにも残さない", async () => {
    const other = posted({ html_url: "https://github.com/acme/oss-kit/issues/77", title: "ほかの人の題", body: "ほかの人の本文" });
    for (const rows of [[posted(), other], [other]]) {
      const at = await look(ISSUE, listed(...rows));
      const kept = JSON.stringify([at.gate.next(), at.saved(), at.logs]);
      for (const text of ["ほかの人", "issues/77"]) expect(kept).not.toContain(text);
    }
  });

  it("まだ出している途中の文は、探さず、重ねて出さない", async () => {
    let release = (_response: Response): void => undefined;
    let begun = (): void => undefined;
    const started = new Promise<void>((resolve) => (begun = resolve));
    const at = await setup({ onPost: () => (begun(), new Promise<Response>((resolve) => (release = resolve))), onList: listed() });
    const first = at.gate.settle(NOTHING, { grants: [], publications: [SEND] });
    await started;
    await at.gate.settle(NOTHING, { grants: [], publications: [SEND], checks: [COMMENT] });
    expect(at.gate.next()).toBeNull();
    release(new Response(JSON.stringify({ html_url: URL_12 }), { status: 201 }));
    await first;
    expect(at.posts()).toHaveLength(1);
    expect(at.gate.next()?.results).toMatchObject([{ url: URL_12, problem: null }]);
  });
});

describe("コンテナとのつなぎ", () => {
  const clients: ClientHttp2Session[] = [];
  afterEach(() => {
    for (const client of clients.splice(0)) client.destroy();
  });
  /** docker exec の代わり。コンテナの側の HTTP/2 をつなぐ */
  const execs = () => {
    const opened: { readonly args: readonly string[]; readonly client: ClientHttp2Session; readonly stream: Duplex; killed: boolean }[] = [];
    const exec = async (args: readonly string[]): Promise<EditorExec> => {
      const [up, down] = [new PassThrough(), new PassThrough()];
      const client = connect("http://nd-runtime", { createConnection: () => Duplex.from({ readable: down, writable: up }) });
      client.on("error", () => undefined);
      clients.push(client);
      const one = { args, client, stream: Duplex.from({ readable: up, writable: down }), killed: false };
      one.stream.on("error", () => undefined);
      opened.push(one);
      return { stream: one.stream, kill: () => void (one.killed = true) };
    };
    return { opened, exec };
  };
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  it("動いているミッションのセッションごとに 1 本張り、止まったら閉じ、切れたら次に張り直す", async () => {
    const { opened, exec } = execs();
    const links = createGithubLinks({ exec, container: (id) => `nd-${id}`, handle: async () => ({ status: 204, headers: {}, body: null }), log: () => undefined });
    links.follow([SESSION]);
    links.follow([SESSION]);
    await tick();
    expect(opened.map((one) => one.args)).toEqual([gateExecArgs(`nd-${SES}`)]);
    opened[0]!.stream.destroy();
    await expect.poll(() => links.size()).toBe(0);
    links.follow([SESSION]);
    await tick();
    expect(opened).toHaveLength(2);
    links.follow([]);
    expect([links.size(), opened[1]!.killed]).toEqual([0, true]);
  });

  it("要求は、つないだセッションのものとして扱う。コンテナが名乗るヘッダーでは変わらない", async () => {
    const { opened, exec } = execs();
    const seen: unknown[] = [];
    const links = createGithubLinks({
      exec,
      container: (id) => `nd-${id}`,
      handle: async (session, { host, path, body }) => {
        seen.push([session, host, path, body.toString()]);
        return { status: 200, headers: { "content-type": "text/plain" }, body: "ok" };
      },
      log: () => undefined,
    });
    links.follow([SESSION]);
    await tick();
    const stream = opened[0]!.client.request({ ":method": "POST", ":path": "/graphql", ":authority": "api.github.com", "x-session": "other" });
    stream.end("{}");
    const parts: Buffer[] = [];
    for await (const part of stream) parts.push(part as Buffer);
    expect(Buffer.concat(parts).toString()).toBe("ok");
    expect(seen).toEqual([[SESSION, "api.github.com", "/graphql", "{}"]]);
    links.follow([]);
  });
});
