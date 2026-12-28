import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PC_CAUSES, PC_DIAGNOSIS_END, PC_DIAGNOSIS_START, type PcCause } from "@nd-factory/contracts/pc-diagnosis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OUTDATED_FILE, REREGISTER_FLAG_FILE, SEND_AT_FILE } from "../src/client.ts";
import { openLog } from "../src/logs.ts";
import { STOP_FILE } from "../src/pc-stops.ts";
import { diagnoseCommand } from "../src/pc-diagnosis.ts";
import type { ProbeDeps } from "../src/service-probe.ts";
import { type RuntimeState, STATE_FILE, writeState } from "../src/state.ts";
import { type RuntimeSnapshot, writeRuntimeStatus } from "../src/status.ts";
import { fakeIo, type FakeServer, MACHINE_ID, reply, startServer, TOKEN } from "./support.ts";

// つながらない PC の診断（docs/nd-factory/pc-diagnosis.md の「確かめるテスト」）

const started = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const names = ["spawn", "exec", "execFile", "fork", "spawnSync", "execSync", "execFileSync"];
  return { ...real, ...Object.fromEntries(names.map((name) => [name, started])) };
});

const NOW = Date.parse("2026-12-27T03:10:00Z");
const before = (ms: number): string => new Date(NOW - ms).toISOString();
/** 出力に出てはいけない目印。PC・利用者・コンテナ・フォルダの名前と、パスに入れる */
const SECRET = "zz-marker";
const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";

let root: string;
let dir: string;
let server: FakeServer;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), `nd-runtime-${SECRET}-`));
  dir = join(root, "state");
  server = await startServer((_req, res) => reply(res, 404, {}, { date: new Date(NOW).toUTCString() }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.close();
  await rm(root, { recursive: true, force: true });
});

const register = async (over: Partial<RuntimeState> = {}): Promise<void> =>
  await writeState(dir, { api: server.origin, token: TOKEN, machine_id: MACHINE_ID, machine_state: "online", key_storage: "file", ...over });
const runAlive = async (): Promise<void> => await writeFile(join(dir, "lock"), String(process.pid));

/** 名前とパスのすべてに目印を入れた状態の写し */
const writeSnapshot = async (over: Partial<RuntimeSnapshot> = {}): Promise<void> =>
  await writeRuntimeStatus(dir, {
    version: "0.60.0",
    pid: process.pid,
    started_at: before(3_600_000),
    paused: false,
    limited: null,
    last_request_at: before(600_000),
    last_ok_at: before(1_200_000),
    sessions: [{ container_id: `c-${SECRET}`, container_name: SECRET, session_id: `w-${SECRET}`, name: SECRET, state: "sending", transcript_path: `/home/${SECRET}/a.jsonl` }],
    collector: "running",
    containers: [{ container_id: `c-${SECRET}`, container_name: SECRET, state: "running", changed_at: before(0) }],
    log_dir: `/home/${SECRET}/logs`,
    log_error: false,
    ...over,
  });
const signingFailure = (key_storage: "secure_enclave" | "tpm" | "file") => ({ signing_failed: { at: before(12_000), key_storage, detail: `/Users/${SECRET}/device-key が無い` } });

async function diagnose(deps: Partial<ProbeDeps> = {}): Promise<{ lines: string[]; text: string; code: number }> {
  const fake = fakeIo({ home: root });
  const code = await diagnoseCommand(dir, fake.io, { nowMs: () => NOW, ...deps });
  expect(fake.err).toEqual([]);
  return { lines: fake.out, text: fake.out.join("\n"), code };
}
const causeOf = (code: PcCause["code"]): PcCause => PC_CAUSES.find((one) => one.code === code)!;

const failsLookup: Partial<ProbeDeps> = { lookup: async () => await Promise.reject(Object.assign(new Error(`getaddrinfo ENOTFOUND ${SECRET}`), { code: "ENOTFOUND" })) };
const stopMark = (over: object = {}): string => JSON.stringify({ kind: "rest", generation: 1, stopped_at: before(0), from: "pc", sessions: [SES], phase: "stopped", left: [SECRET], ...over });

type Case = { readonly code: PcCause["code"]; readonly name: string; readonly given: () => Promise<Partial<ProbeDeps> | void> };
const CASES: readonly Case[] = [
  { code: "PC-01", name: "登録の記録が無い", given: async () => undefined },
  {
    code: "PC-02",
    name: "登録の記録の形が違う",
    given: async () => {
      await register();
      await writeFile(join(dir, STATE_FILE), `{"${SECRET}`);
    },
  },
  { code: "PC-03", name: "登録が解除された", given: async () => await register({ machine_state: "deleted" }) },
  { code: "PC-03", name: "登録が停止された", given: async () => await register({ machine_state: "suspended" }) },
  {
    code: "PC-03",
    name: "登録し直しの印がある",
    given: async () => {
      await register();
      await writeFile(join(dir, REREGISTER_FLAG_FILE), before(0));
    },
  },
  {
    code: "PC-04",
    name: "止めた印がある",
    given: async () => {
      await register();
      await writeFile(join(dir, STOP_FILE), stopMark());
    },
  },
  {
    code: "PC-05",
    name: "求められた最小の版の記録がある",
    given: async () => {
      await register();
      await writeFile(join(dir, OUTDATED_FILE), JSON.stringify({ min_version: "0.70.0" }));
    },
  },
  {
    code: "PC-06",
    name: "応答の Date と 5 分を超えてずれている",
    given: async () => {
      await register();
      return { nowMs: () => NOW + 301_000 };
    },
  },
  {
    code: "PC-06",
    name: "時計のずれで止まった",
    given: async () => {
      await register();
      await writeSnapshot({ stopped: { reason: "clock_skew", exit_code: 1 } });
    },
  },
  ...(
    [
      ["PC-11", "secure_enclave"],
      ["PC-12", "tpm"],
      ["PC-13", "file"],
    ] as const
  ).flatMap(([code, kind]) =>
    [true, false].map((isAlive): Case => ({
      code,
      name: `${kind} で署名できない（常駐が${isAlive ? "動いている" : "止まっている"}）`,
      given: async () => {
        await register({ key_storage: kind });
        await writeSnapshot(signingFailure(kind));
        if (isAlive) await runAlive();
      },
    })),
  ),
  {
    code: "PC-21",
    name: "名前を引けない",
    given: async () => {
      await register();
      return failsLookup;
    },
  },
  {
    code: "PC-22",
    name: "つながらない",
    given: async () => {
      await register();
      await server.close();
    },
  },
  {
    code: "PC-22",
    name: "上限までに応えない",
    given: async () => {
      // 上限の長さは待たない。要求が届いた所で、上限を過ぎたことにする
      const limit = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
      await server.close();
      server = await startServer(() => limit.abort(new DOMException("timeout", "TimeoutError")));
      await register();
    },
  },
  {
    code: "PC-23",
    name: "TLS のやり取りが成り立たない",
    given: async () => await register({ api: server.origin.replace("http:", "https:") }),
  },
  {
    code: "PC-24",
    name: "5xx が返る",
    given: async () => {
      await server.close();
      server = await startServer((_req, res) => reply(res, 503, { message: SECRET }, { date: new Date(NOW).toUTCString() }));
      await register();
    },
  },
  {
    code: "PC-24",
    name: "入口は応えるが、常駐の要求に 5xx が返っている",
    given: async () => {
      await register();
      await runAlive();
      await writeSnapshot({ last_failure: { at: before(5_000), reason: "503" } });
    },
  },
  {
    code: "PC-31",
    name: "常駐が動いていない",
    given: async () => {
      await register();
      await writeSnapshot({ stopped: { reason: "signal", exit_code: 0 } });
    },
  },
  {
    code: "PC-32",
    name: "今の接続は通るのに、常駐の最後の失敗が network",
    given: async () => {
      await register();
      await runAlive();
      await writeSnapshot({ last_failure: { at: before(5_000), reason: "network", network: "dns" } });
    },
  },
  {
    code: "PC-41",
    name: "3 分以内に届いた",
    given: async () => {
      await register();
      await runAlive();
      await writeSnapshot({ last_ok_at: before(170_000) });
    },
  },
  {
    code: "PC-99",
    name: "どれにも当たらない",
    given: async () => {
      await register();
      await runAlive();
      await writeSnapshot();
    },
  },
];

it("対応表のすべての番号に、下の場面がある", () => {
  expect(new Set(CASES.map(({ code }) => code))).toEqual(new Set(PC_CAUSES.map(({ code }) => code)));
});

describe.each(CASES)("$code: $name", ({ code, given }) => {
  it("先頭に原因の番号・原因・直し方が出て、名前・ID・接続先・パスが出ない", async () => {
    const deps = (await given()) ?? {};
    const { host } = new URL(server.origin);
    const { lines, text, code: exit } = await diagnose(deps);
    const { cause, fix } = causeOf(code);
    expect(exit).toBe(0);
    expect(lines.slice(0, 3)).toEqual([PC_DIAGNOSIS_START, `原因: ${code} ${cause}`, `直し方: ${fix}`]);
    expect(lines.at(-1)).toBe(PC_DIAGNOSIS_END);
    for (const hidden of [SECRET, MACHINE_ID, SES, TOKEN, host, root]) expect(text).not.toContain(hidden);
    expect(text).not.toMatch(/(^|[\s（「:=])[/~]/m);
  });
});

it("2 つ以上に当たれば、表の上のものが原因に、残りが「ほかに見つかったこと」に出る", async () => {
  await register();
  await writeSnapshot({ ...signingFailure("tpm") });
  await writeFile(join(dir, OUTDATED_FILE), JSON.stringify({ min_version: "0.70.0" }));
  const { lines } = await diagnose(failsLookup);
  expect(lines[1]).toContain("PC-05");
  expect(lines[3]).toBe(`ほかに見つかったこと: PC-12 ${causeOf("PC-12").cause}・PC-21 ${causeOf("PC-21").cause}`);
});

it("戻している途中の PC は、休ませているとみなさない", async () => {
  await register();
  await writeFile(join(dir, STOP_FILE), stopMark({ phase: "starting" }));
  expect((await diagnose()).text).not.toContain("PC-04");
});

it("状態の行に、常駐・時刻・署名・登録・接続・時計のずれ・最後の失敗が出る", async () => {
  await register({ key_storage: "secure_enclave" });
  await runAlive();
  await writeSnapshot({ ...signingFailure("secure_enclave"), last_failure: { at: before(5_000), reason: "network", network: "tls" } });
  await writeFile(join(dir, SEND_AT_FILE), `${NOW - 12_000}\n`);
  const { lines } = await diagnose({ nowMs: () => NOW + 1_000 });
  expect(lines.slice(4, -2)).toEqual([
    "調べた時刻: 2026-12-27T03:10:01Z",
    "常駐: 動いている（バージョン 0.60.0、起動 2026-12-27T02:10:00Z）",
    "最後に送ろうとした時刻: 2026-12-27T03:09:48Z",
    "最後に届いた時刻: 2026-12-27T02:50:00Z",
    "常駐の最後の失敗: network・tls（2026-12-27T03:09:55Z）",
    "署名: 失敗（Secure Enclave、2026-12-27T03:09:48Z）",
    "登録: 使える",
    "サービスへの接続: 名前を引ける・接続できる・応答がある",
    "時計のずれ: 1 秒",
  ]);
});

it("状態の写しの理由やバージョンに文やパスが入っていても、出さない", async () => {
  await register();
  await writeSnapshot({ version: `/opt/${SECRET}`, stopped: { reason: `~/${SECRET} が無い`, exit_code: 1 }, last_failure: { at: before(0), reason: `${SECRET} に失敗` } });
  const { text } = await diagnose();
  expect(text).toContain("PC-31");
  expect(text).not.toContain(SECRET);
});

describe("直近のログ", () => {
  const writeLog = (withSessions: boolean): void => {
    let now = NOW - 60_000;
    const log = openLog(dir, () => now);
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const next = (write: () => void): void => {
      now += 1_000;
      write();
    };
    next(() => log.info("run_started", { version: "0.60.0" }));
    for (let i = 0; i < 5; i += 1) {
      next(() => log.warn("send_failed", { kind: "heartbeat", reason: "network", failures: i + 1 }));
      if (withSessions) log.warn("send_failed", { kind: "chunk", session_id: SES, reason: "503", failures: 9 });
    }
    next(() => log.error("run_error", { reason: "signing_failed", key_storage: "file", detail: `/Users/${SECRET}` }));
    // 原因に関わらない種類
    next(() => log.info("storage_docker_disk_missing"));
  };

  it("原因に関わる種類の新しい方から 5 行だけを、古い順に出す", async () => {
    await register();
    writeLog(false);
    const { lines } = await diagnose();
    const logged = lines.slice(lines.indexOf("直近のログ:") + 1, -1);
    expect(logged).toHaveLength(5);
    expect(logged[0]).toMatch(/^ {2}\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z send_failed kind=heartbeat reason=network failures=2$/);
    expect(logged.at(-1)).toMatch(/Z run_error reason=signing_failed$/);
  });

  it("セッションの行があっても無くても、出力が変わらない", async () => {
    await register();
    writeLog(false);
    const { text } = await diagnose();
    await rm(join(dir, "logs"), { recursive: true });
    writeLog(true);
    expect((await diagnose()).text).toBe(text);
  });
});

describe("読むだけ", () => {
  const contentsOf = async (): Promise<unknown[]> =>
    await Promise.all(
      (await readdir(dir, { recursive: true, withFileTypes: true })).map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        const { mtimeMs } = await stat(path);
        return [path, mtimeMs, entry.isFile() ? await readFile(path, "utf8") : null];
      }),
    );

  it("状態ディレクトリを変えず、ほかのプログラムを起動しない", async () => {
    await register();
    await writeSnapshot(signingFailure("secure_enclave"));
    await mkdir(join(dir, "logs"));
    const before = [await contentsOf(), (await stat(dir)).mtimeMs];
    await diagnose();
    expect([await contentsOf(), (await stat(dir)).mtimeMs]).toEqual(before);
    expect(started).not.toHaveBeenCalled();
  });

  it("接続先へ、認証の情報も PC の ID も付けずに GET を 1 回だけ送り、リダイレクトに従わない", async () => {
    await server.close();
    server = await startServer((_req, res) => reply(res, 302, {}, { location: "/moved" }));
    await register();
    await diagnose();
    expect(server.requests.map(({ method, path }) => `${method} ${path}`)).toEqual(["GET /"]);
    const { headers } = server.requests[0]!;
    expect(Object.keys(headers).filter((name) => /^(authorization|dpop|cookie|nd-)/.test(name))).toEqual([]);
    expect(JSON.stringify(headers)).not.toContain(MACHINE_ID);
  });
});
