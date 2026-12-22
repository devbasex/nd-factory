import { connect, type ClientHttp2Session } from "node:http2";
import { Duplex, PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";

// ミッションのセッションの git と gh の要求を受け、依頼をサーバーへ送り、答えの許可で通す（docs/nd-factory/detail/work-repository.md の「GitHub の仲立ち」）

let h: Harness | undefined;
let client: ClientHttp2Session | undefined;
afterEach(async () => {
  client?.destroy();
  await h?.cleanup();
  h = undefined;
});

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as const;
const LOGIN = "example-login-value-1597";
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
/** ミッションのセッションが 1 つ動いている */
const docker: CommandRunner = async (args) => {
  if (args[0] === "version") return ok("29.0.0");
  if (args[0] === "ps") return ok(args.some((arg) => arg.includes("consult-branch")) ? `${SES} acme/ndf-home mission/${SES}` : `${SES} running`);
  if (args.at(-1) === "github-token") return ok(`${LOGIN}\n`);
  if (args[1] === "create" || args[0] === "image" || args[0] === "run") return ok("");
  return { code: 1, stdout: "", stderr: "No such volume" };
};
const github: typeof fetch = async (input, init) => {
  const name = /repos\/acme\/([a-z-]+)/.exec(String(input))?.[1];
  if (new Headers(init?.headers).get("authorization") !== `Bearer ${LOGIN}`) return new Response("{}", { status: 401 });
  return init?.method === "POST" ? new Response('{"number":9}', { status: 201 }) : new Response(JSON.stringify({ id: name === "api" ? 7 : 1, full_name: `acme/${name}`, private: true, visibility: "private", default_branch: "main" }));
};

describe("runCommand: GitHub の仲立ち", () => {
  it("断った書き込みを依頼として送り、許可を受け取ると通し、記録を送る。ログインはサーバーにもログにも出ない", async () => {
    h = await createHarness();
    const { server, io } = h;
    const [up, down] = [new PassThrough(), new PassThrough()];
    h.start({
      sessionDocker: docker,
      githubFetch: github,
      editorExec: async () => {
        client = connect("http://nd-runtime", { createConnection: () => Duplex.from({ readable: down, writable: up }) });
        client.on("error", () => undefined);
        return { stream: Duplex.from({ readable: up, writable: down }), kill: () => undefined };
      },
    });
    await h.runUntil(() => client !== undefined && server.githubUpdates.length > 0);
    // 見つけたら、答えの許可を受け取りに 1 回行く
    expect(server.githubUpdates[0]).toEqual({ asks: [], results: [], writes: [] });

    const create = async (): Promise<number> =>
      await new Promise((resolve, reject) => {
        const stream = client!.request({ ":method": "POST", ":path": "/repos/acme/api/issues", ":authority": "api.github.com" });
        stream.on("response", (headers) => resolve(Number(headers[":status"])));
        stream.on("error", reject);
        stream.resume();
        stream.end(JSON.stringify({ title: "a", body: "b" }));
      });
    expect(await create()).toBe(403);
    server.githubAnswer = { grants: [{ session_id: SES, repository_id: 7 }], publications: [] };
    await h.runUntil(() => server.githubUpdates.some((update) => update.asks.length > 0));
    expect(server.githubUpdates.flatMap((update) => update.asks)).toMatchObject([{ session_id: SES, repository_id: 7, publication: null }]);

    expect(await create()).toBe(201);
    await h.runUntil(() => server.githubUpdates.flatMap((update) => update.writes).length >= 2);
    expect(server.githubUpdates.flatMap((update) => update.writes)).toMatchObject([{ repository_id: 7, kind: "issue", outcome: "asked" }, { repository_id: 7, kind: "issue", outcome: "done" }]);
    const written = JSON.stringify([server.githubUpdates, server.heartbeats, io.err, io.out]);
    expect(written).not.toContain(LOGIN);
    expect(JSON.stringify([io.err, io.out])).not.toContain("acme/api");
  });
});
