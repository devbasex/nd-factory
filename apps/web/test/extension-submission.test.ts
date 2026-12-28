import { commitVersions } from "@nd-factory/contracts/git-version";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mainStatus } from "../scripts/browser-extension-status.ts";
import { mainSubmit, type SubmitDeps } from "../scripts/submit-browser-extension.ts";

// 拡張機能の新しい版の提出と、状態の読み取り（docs/nd-factory/browser-extension-submission.md）。
// ストアと gcloud は作り物で、Git の履歴だけを一時のリポジトリに本当に作る

const TOKEN = "acme-token";
const ACCOUNT = "submitter@acme.example.com";
const PUBLISHER = "acme-publisher";
const ENV = { CHROME_STORE_PUBLISHER_ID: PUBLISHER, CHROME_STORE_SERVICE_ACCOUNT: ACCOUNT };

const MANIFEST = "apps/browser-extension/public/manifest.json";
const JA = "apps/browser-extension/public/_locales/ja/messages.json";
const ICON = "apps/browser-extension/public/icon-128.png";
const SOURCE = "apps/browser-extension/src/background.ts";
const LISTING = "docs/operations/browser-extension-store/listing.md";
const PROMO = "docs/operations/browser-extension-store/promo.png";
const PRIVACY = "docs/nd-factory/browser-extension-privacy.md";

const manifest = (more: object = {}) => JSON.stringify({ name: "__MSG_name__", permissions: ["scripting"], host_permissions: ["https://a.example.com/*"], ...more });
const messages = (name: string, description: string, use = "使う") => JSON.stringify({ name: { message: name }, description: { message: description }, use: { message: use } });
const listing = (description: string) => `# 文\n\n## Store listing\n\n### 詳しい説明\n\n${description}\n\n## Distribution\n\n無料\n`;
const FIRST = { [MANIFEST]: manifest(), [JA]: messages("名前", "説明"), [ICON]: "icon", [SOURCE]: "1", [LISTING]: listing("はじめ"), [PROMO]: "promo", [PRIVACY]: "方針", "package-lock.json": "{}" };

let root: string;
const git = (day: number, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=acme", "-c", "user.email=ops@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, env: { ...process.env, GIT_COMMITTER_DATE: `2026-12-${day}T10:00:00+09:00` } });
/** 12 月 `day` 日 10 時 0 分（日本時間）のコミット。拡張機能を変えていれば、バージョンは `2026.12<day>.1000.1` になる */
function commit(day: number, files: Record<string, string>, pushed = true): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  git(day, "add", ".");
  git(day, "commit", "-q", "-m", "変更");
  if (pushed) git(day, "update-ref", "refs/remotes/origin/main", "HEAD");
}
const version = (day: number) => `2026.12${day}.1000.1`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nd-extension-submission-"));
  git(10, "init", "-q", "-b", "main");
  commit(10, FIRST);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const revision = (state: string, ...versions: string[]) => ({ state, distributionChannels: versions.map((crxVersion) => ({ crxVersion })) });
const PUBLISHED = { publishedItemRevisionStatus: revision("PUBLISHED", version(10)) };

type Reply = { status?: number; body: unknown };
/** 作り物のストア。`publish` を受けると、差し替えた版が審査待ちになる */
function world(first: object = PUBLISHED, replies: { upload?: Reply; publish?: Reply; polled?: string } = {}) {
  let item: object = first;
  let clock = 0;
  const calls: string[] = [];
  const requests: { url: string; init: RequestInit }[] = [];
  const gcloud: string[][] = [];
  const out: string[] = [];
  const latest = () => commitVersions(root, ["apps/browser-extension"])[0]!.version;
  const deps: Partial<SubmitDeps> = {
    repo: root,
    pack: async () => ({ version: `${latest()}.1`, zip: new Uint8Array([1, 2, 3]), history: () => ({ commits: commitVersions(root, ["apps/browser-extension"]), paths: ["apps/browser-extension"], lockPattern: "/(zod)/-/" }) }),
    gcloud: (args) => {
      gcloud.push([...args]);
      return { status: 0, stdout: `${TOKEN}\n`, stderr: "" };
    },
    fetch: async (url, init) => {
      const operation = url.slice(url.lastIndexOf(":") + 1);
      calls.push(operation);
      requests.push({ url, init });
      const reply = (operation === "upload" && replies.upload) || (operation === "publish" && replies.publish) || undefined;
      if (reply) return Response.json(reply.body, { status: reply.status ?? 200 });
      if (operation === "upload") return Response.json({ uploadState: "SUCCEEDED", crxVersion: `${latest()}.1` });
      if (operation === "publish") {
        item = { ...PUBLISHED, submittedItemRevisionStatus: revision("PENDING_REVIEW", `${latest()}.1`) };
        return Response.json({ state: "PENDING_REVIEW" });
      }
      return Response.json(calls.includes("upload") && replies.polled ? { ...item, lastAsyncUploadState: replies.polled } : item);
    },
    sleep: async (ms) => (clock += ms),
    now: () => clock,
    out: (line) => out.push(line),
    err: (line) => out.push(line),
  };
  return {
    calls,
    requests,
    gcloud,
    sent: () => calls.filter((call) => call !== "fetchStatus"),
    text: () => out.join("\n"),
    submit: (...argv: string[]) => mainSubmit(argv, ENV, deps),
    status: () => mainStatus(ENV, deps),
    deps,
  };
}
const confirmation = async (first?: object): Promise<string> => {
  const dry = world(first);
  await dry.submit();
  return /確認の値: (\S+)/.exec(dry.text())![1]!;
};

describe("変わらない版", () => {
  it("--data-unchanged で zip を差し替えて審査へ出し、版と「審査待ち」を出す", async () => {
    commit(11, { [SOURCE]: "2", [JA]: messages("名前", "説明", "この文言は比べない") });
    const store = world();
    expect(await store.submit("--data-unchanged"), store.text()).toBe(0);
    expect(store.calls).toEqual(["fetchStatus", "upload", "publish", "fetchStatus"]);
    expect(store.text()).toContain(`提出した版: ${version(11)} 審査待ち`);
    expect(JSON.parse(store.requests[2]!.init.body as string)).toEqual({ publishType: "DEFAULT_PUBLISH", blockOnWarnings: true });
    expect(store.gcloud).toEqual([["auth", "print-access-token", `--impersonate-service-account=${ACCOUNT}`, "--scopes=https://www.googleapis.com/auth/chromewebstore"]]);
  });

  it("引数が無ければ、変わったファイルと確認の値を出し、読むだけの権限で動いて、何も送らずに失敗で終わる", async () => {
    commit(11, { [SOURCE]: "2" });
    const store = world();
    expect(await store.submit()).toBe(1);
    expect(store.sent()).toEqual([]);
    expect(store.text()).toContain(SOURCE);
    expect(store.text()).toMatch(/確認の値: [0-9a-f]{16}/);
    expect(store.gcloud[0]).toContain("--scopes=https://www.googleapis.com/auth/chromewebstore.readonly");
  });
});

/** 変えるファイルと、直す欄（zip から入るものは無い） */
const CHANGES: Record<string, [Record<string, string>, string | undefined]> = {
  権限: [{ [MANIFEST]: manifest({ permissions: ["scripting", "tabs"] }) }, "権限の理由（permissions）"],
  ホストの権限: [{ [MANIFEST]: manifest({ host_permissions: ["https://b.example.com/*"] }) }, "権限の理由（host_permissions）"],
  差し込む先: [{ [MANIFEST]: manifest({ content_scripts: [{ matches: ["https://b.example.com/*"] }] }) }, "権限の理由（content_scripts）"],
  名前: [{ [JA]: messages("別の名前", "説明") }, undefined],
  短い説明: [{ [JA]: messages("名前", "別の説明") }, undefined],
  ストアの欄の文: [{ [LISTING]: listing("変えた") }, "Store listing › 詳しい説明"],
  図: [{ [PROMO]: "変えた" }, "promo.png"],
  アイコン: [{ [ICON]: "変えた" }, "ショップ アイコン"],
  プライバシーの方針: [{ [PRIVACY]: "変えた" }, "Data usage"],
};

describe.each(Object.entries(CHANGES))("%s が変わった版", (_name, [files, field]) => {
  beforeEach(() => commit(11, { [SOURCE]: "2", ...files }));

  it("--data-unchanged では、違いを出して何も送らない", async () => {
    const store = world();
    expect(await store.submit("--data-unchanged")).toBe(1);
    expect(store.sent()).toEqual([]);
    expect(store.text()).toMatch(/^ {2}(権限|名前と短い説明|文と図) /m);
  });

  it("承認の後の確認の値で、直す欄が無ければ審査へ出し、あれば zip だけを差し替えて欄の名前を出す", async () => {
    const store = world();
    expect(await store.submit("--confirm", await confirmation()), store.text()).toBe(0);
    expect(store.sent()).toEqual(field === undefined ? ["upload", "publish"] : ["upload"]);
    if (field !== undefined) expect(store.text()).toContain(field);
    expect(store.text()).not.toContain("Distribution");
  });
});

describe.each(["CANCELLED", "REJECTED"])("最後に提出した版が %s のとき", (state) => {
  const after = { ...PUBLISHED, submittedItemRevisionStatus: revision(state, version(11)) };
  const changed = { [MANIFEST]: manifest({ permissions: ["tabs"] }), [LISTING]: listing("変えた") };

  it.each([
    ["その版の変化が残っている", {}],
    ["変化を元に戻した", { [MANIFEST]: FIRST[MANIFEST]!, [LISTING]: FIRST[LISTING]! }],
  ])("%s版も、変わらない版として出せない", async (_name, files) => {
    commit(11, { [SOURCE]: "2", ...changed });
    commit(12, { [SOURCE]: "3", ...files });
    const store = world(after);
    expect(await store.submit("--data-unchanged")).toBe(1);
    expect(store.sent()).toEqual([]);
    expect(store.text()).toContain("オーナーの承認を受ける");
    expect(store.text()).toContain("権限の理由（permissions）");
  });
});

it("変わったファイルの一覧は、断られた版からでなく、公開中の版からの違いを出す", async () => {
  commit(11, { [SOURCE]: "2" });
  commit(12, { "apps/browser-extension/src/popup.ts": "1" });
  const store = world({ ...PUBLISHED, submittedItemRevisionStatus: revision("REJECTED", version(11)) });
  await store.submit();
  expect(store.text()).toContain(SOURCE);
});

describe("何も送らずに止まる", () => {
  beforeEach(() => commit(11, { [SOURCE]: "2" }));
  const stops = async (first: object, argv: string[], reason: string) => {
    const store = world(first);
    expect(await store.submit(...argv)).toBe(1);
    expect(store.sent()).toEqual([]);
    expect(store.text()).toContain(reason);
  };

  it("確認の値が今の中身と合わない", async () => {
    const approved = await confirmation();
    commit(12, { [LISTING]: listing("承認の後に変えた") });
    await stops(PUBLISHED, ["--confirm", approved], "確認の値が、今の中身と合わない");
  });
  it("前の版が審査待ち", () => stops({ ...PUBLISHED, submittedItemRevisionStatus: revision("PENDING_REVIEW", version(10)) }, ["--data-unchanged"], "審査待ち"));
  it("同じバージョン", () => stops({ publishedItemRevisionStatus: revision("PUBLISHED", version(11)) }, ["--data-unchanged"], `提出した版: ${version(11)} 公開された`));
  it("最後に提出した版より古い", () => stops({ ...PUBLISHED, submittedItemRevisionStatus: revision("REJECTED", version(12)) }, ["--data-unchanged"], "より新しくない"));
  it("main に入っていないコミット", async () => {
    commit(12, { [SOURCE]: "3" }, false);
    await stops(PUBLISHED, ["--data-unchanged"], "origin/main に入っていない");
  });
  it("コミットしていない変更", async () => {
    writeFileSync(join(root, SOURCE), "3");
    await stops(PUBLISHED, ["--data-unchanged"], "コミットしていない変更");
  });
  it.each([
    ["公開中の版が無い", {}],
    ["公開中の版が 2 つある", { publishedItemRevisionStatus: revision("PUBLISHED", version(10), "2026.1209.1000.1") }],
    ["もとのコミットが無い", { publishedItemRevisionStatus: revision("PUBLISHED", "2026.1209.1000.1") }],
  ])("%sとき、変わらない版として出せない", (_name, first) => stops(first, ["--data-unchanged"], "比べる版を 1 つに決められない"));
  it("両方の引数か、知らない引数", async () => {
    for (const argv of [["--data-unchanged", "--confirm", "x"], ["--force"], ["--confirm"]]) {
      const store = world();
      expect(await store.submit(...argv)).toBe(2);
      expect(store.calls).toEqual([]);
    }
  });
});

it("比べる版が決まらないときは、承認の後でも zip の差し替えだけを行う", async () => {
  const store = world({});
  expect(await store.submit("--confirm", await confirmation({}))).toBe(0);
  expect(store.sent()).toEqual(["upload"]);
});

describe("zip の差し替え", () => {
  beforeEach(() => commit(11, { [SOURCE]: "2" }));
  const uploading = { upload: { body: { uploadState: "IN_PROGRESS" } } };

  it("処理が続いていれば、終わるのを待ってから審査へ出す", async () => {
    const store = world(PUBLISHED, { ...uploading, polled: "SUCCEEDED" });
    expect(await store.submit("--data-unchanged")).toBe(0);
    expect(store.calls).toEqual(["fetchStatus", "upload", "fetchStatus", "publish", "fetchStatus"]);
  });

  it.each([
    ["失敗した", { ...uploading, polled: "FAILED" }],
    ["5 分たっても終わらない", { ...uploading, polled: "IN_PROGRESS" }],
    ["ストアが読んだバージョンが違う", { upload: { body: { uploadState: "SUCCEEDED", crxVersion: "1.0" } } }],
  ])("%sら、審査へ出さない", async (_name, replies) => {
    const store = world(PUBLISHED, replies);
    expect(await store.submit("--data-unchanged")).toBe(1);
    expect(store.sent()).toEqual(["upload"]);
  });
});

describe("状態の読み取り", () => {
  const submitted = (state: string) => ({ ...PUBLISHED, submittedItemRevisionStatus: revision(state, version(11)) });
  it.each([
    [submitted("PENDING_REVIEW"), [`提出した版: ${version(11)} 審査待ち`, `公開中の版: ${version(10)} 公開された`]],
    [submitted("REJECTED"), [`提出した版: ${version(11)} 断られた`, `公開中の版: ${version(10)} 公開された`]],
    [submitted("CANCELLED"), [`提出した版: ${version(11)} 提出を取り消した`, `公開中の版: ${version(10)} 公開された`]],
    [submitted("STAGED"), [`提出した版: ${version(11)} STAGED`, `公開中の版: ${version(10)} 公開された`]],
    [PUBLISHED, [`提出した版: ${version(10)} 公開された`]],
  ])("提出した版のバージョンと状態を出す（%#）", async (first, lines) => {
    const store = world(first);
    expect(await store.status()).toBe(0);
    expect(store.text().split("\n")).toEqual(lines);
    expect(store.gcloud[0]).toContain("--scopes=https://www.googleapis.com/auth/chromewebstore.readonly");
  });

  it("公開の停止と、違反の警告も出す", async () => {
    const store = world({ ...PUBLISHED, takenDown: true, warned: true });
    await store.status();
    expect(store.text()).toContain("公開が停止されている");
    expect(store.text()).toContain("違反の警告");
  });
});

describe("失敗の出力に、token とアカウントのアドレスと発行者の ID を載せない", () => {
  const expectHidden = (text: string) => {
    for (const value of [TOKEN, ACCOUNT, PUBLISHER]) expect(text).not.toContain(value);
  };
  const body = { error: { status: "INVALID_ARGUMENT", message: `${ACCOUNT} ${TOKEN}`, details: [{ warnings: [{ reason: "BROAD_HOSTS" }], name: `publishers/${PUBLISHER}` }] } };

  it("ストアが警告で断ったときは、状態の番号と理由を出す", async () => {
    commit(11, { [SOURCE]: "2" });
    const store = world(PUBLISHED, { publish: { status: 400, body } });
    expect(await store.submit("--data-unchanged")).toBe(1);
    expect(store.text()).toMatch(/HTTP 400.*INVALID_ARGUMENT.*BROAD_HOSTS/);
    expectHidden(store.text());
  });

  it("gcloud の失敗と、通信の失敗", async () => {
    const refused = world();
    refused.deps.gcloud = () => ({ status: 1, stdout: "", stderr: `ERROR: PERMISSION_DENIED: ${ACCOUNT}` });
    expect(await refused.status()).toBe(1);
    expect(refused.text()).toContain("PERMISSION_DENIED");
    const broken = world();
    broken.deps.fetch = async (url, init) => Promise.reject(new Error(`${url} ${JSON.stringify(init.headers)}`));
    expect(await broken.status()).toBe(1);
    expectHidden(refused.text() + broken.text());
  });

  it("環境変数が無ければ、その名前を出して止まる", async () => {
    const store = world();
    expect(await mainStatus({}, store.deps)).toBe(2);
    expect(store.text()).toContain("CHROME_STORE_SERVICE_ACCOUNT");
    expect(store.gcloud).toEqual([]);
  });
});
