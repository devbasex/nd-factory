import { spawnSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { STORE_ITEM_ID } from "../src/screens/shared/store-item.ts";

// Chrome Web Store API（v2）の呼び出しと、状態の出し方（docs/nd-factory/browser-extension-submission.md）。
// 出力は公開の Issue に写されるので、token・サービスアカウントのアドレス・発行者の ID を伏せてから出す

const API = "https://chromewebstore.googleapis.com";
const SCOPE = "https://www.googleapis.com/auth/chromewebstore";
const REQUEST_TIMEOUT_MS = 60_000;
const UPLOAD_LIMIT_MS = 5 * 60_000;
const UPLOAD_POLL_MS = 5_000;

type GcloudResult = { status: number | null; stdout: string; stderr: string };
/** 外に触れるもの。テストでは作り物に差し替える */
export type StoreDeps = {
  gcloud: (args: readonly string[]) => GcloudResult;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
  out: (line: string) => void;
  err: (line: string) => void;
};

const defaults: StoreDeps = {
  gcloud: (args) => spawnSync("gcloud", args, { encoding: "utf8", timeout: REQUEST_TIMEOUT_MS }),
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => setTimeout(ms),
  now: () => Date.now(),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

/** 送らずに（か、途中で）止まる理由 */
export class Stop extends Error {}

const revision = z.object({ state: z.string().optional(), distributionChannels: z.array(z.object({ crxVersion: z.string().optional() })).optional() });
const itemStatus = z.object({
  publishedItemRevisionStatus: revision.optional(),
  submittedItemRevisionStatus: revision.optional(),
  lastAsyncUploadState: z.string().optional(),
  takenDown: z.boolean().optional(),
  warned: z.boolean().optional(),
});
const uploaded = z.object({ uploadState: z.string().optional(), crxVersion: z.string().optional() });
const failure = z.object({ error: z.object({ status: z.string().optional(), message: z.string().optional(), details: z.unknown().optional() }) });

type Revision = z.infer<typeof revision>;
export type ItemStatus = z.infer<typeof itemStatus>;

/** 版のバージョン。段階的に配っている間は、2 つ以上になりうる */
export const versionsOf = (one: Revision | undefined): string[] => [...new Set((one?.distributionChannels ?? []).flatMap(({ crxVersion }) => crxVersion ?? []))];

const STATE_TEXT: Readonly<Record<string, string>> = { PENDING_REVIEW: "審査待ち", REJECTED: "断られた", CANCELLED: "提出を取り消した", PUBLISHED: "公開された" };
const revisionText = (one: Revision): string => `${versionsOf(one).join("・") || "バージョン不明"} ${STATE_TEXT[one.state ?? ""] ?? one.state ?? "状態不明"}`;

export function statusLines({ publishedItemRevisionStatus: published, submittedItemRevisionStatus: submitted, takenDown, warned }: ItemStatus): string[] {
  const latest = submitted ?? published;
  return [
    latest === undefined ? "提出した版は無い" : `提出した版: ${revisionText(latest)}`,
    ...(submitted !== undefined && published !== undefined ? [`公開中の版: ${revisionText(published)}`] : []),
    ...(takenDown ? ["公開が停止されている。理由はダッシュボードで見る"] : []),
    ...(warned ? ["違反の警告を受けている。直さないと公開が停止される。中身はダッシュボードで見る"] : []),
  ];
}

export type Store = {
  status: () => Promise<ItemStatus>;
  /** zip を差し替え、ストアが処理し終えるまで待つ */
  upload: (zip: Uint8Array, version: string) => Promise<void>;
  publish: () => Promise<void>;
};

function accessToken(gcloud: StoreDeps["gcloud"], account: string, scope: string): string {
  const { status, stdout, stderr } = gcloud(["auth", "print-access-token", `--impersonate-service-account=${account}`, `--scopes=${scope}`]);
  const token = stdout?.trim();
  if (status === 0 && token) return token;
  // gcloud の失敗の文は、サービスアカウントと本人のアドレスを含むので、エラーの種類の名前だけを出す
  const reason = status === null ? "gcloud を起動できないか、時間切れになった" : (/\b[A-Z]+_[A-Z_]+\b/.exec(stderr)?.[0] ?? "gcloud にログインしていないか、代わりに使う権限が無い");
  throw new Stop(`提出用のアカウントの token を受け取れない: ${reason}`);
}

function openStore(deps: StoreDeps, publisher: string, token: string): Store {
  const item = `publishers/${encodeURIComponent(publisher)}/items/${STORE_ITEM_ID}`;
  async function call<T>(shape: z.ZodType<T>, method: "GET" | "POST", path: string, body?: { type: string; content: BodyInit }, timeout = REQUEST_TIMEOUT_MS): Promise<T> {
    const response = await deps.fetch(`${API}/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": body.type }) },
      ...(body && { body: body.content }),
      signal: AbortSignal.timeout(timeout),
    });
    const text = await response.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const operation = path.slice(path.lastIndexOf(":") + 1);
    if (!response.ok) {
      const { status, message, details } = failure.safeParse(json).data?.error ?? {};
      throw new Stop([`ストアの ${operation} が失敗した（HTTP ${response.status}）`, status, message, details && JSON.stringify(details)].filter(Boolean).join(": "));
    }
    const parsed = shape.safeParse(json);
    if (!parsed.success) throw new Stop(`ストアの ${operation} の応答の形が違う`);
    return parsed.data;
  }
  const status = () => call(itemStatus, "GET", `v2/${item}:fetchStatus`);

  return {
    status,
    async upload(zip, version) {
      const deadline = deps.now() + UPLOAD_LIMIT_MS;
      const { uploadState, crxVersion } = await call(uploaded, "POST", `upload/v2/${item}:upload`, { type: "application/zip", content: new Uint8Array(zip) }, UPLOAD_LIMIT_MS);
      let state = uploadState;
      while (state === "IN_PROGRESS") {
        if (deps.now() >= deadline) throw new Stop("zip の差し替えが 5 分で終わらない。審査へは出していない");
        await deps.sleep(UPLOAD_POLL_MS);
        state = (await status()).lastAsyncUploadState;
      }
      if (state !== "SUCCEEDED") throw new Stop(`zip の差し替えに失敗した（${state ?? "状態不明"}）。審査へは出していない`);
      if (crxVersion !== undefined && crxVersion !== version) throw new Stop(`ストアが読んだバージョン ${crxVersion} が、zip の ${version} と違う。審査へは出していない`);
    },
    async publish() {
      const request = { publishType: "DEFAULT_PUBLISH", blockOnWarnings: true };
      await call(z.object({}), "POST", `v2/${item}:publish`, { type: "application/json", content: JSON.stringify(request) });
    },
  };
}

/** ストアを開いて `body` を動かす。終了コードは 0 済んだ・1 止まった・2 環境変数が無い */
export async function withStore(
  env: Readonly<Record<string, string | undefined>>,
  scope: "write" | "read",
  overrides: Partial<StoreDeps>,
  body: (store: Store, out: (line: string) => void) => Promise<void>,
): Promise<0 | 1 | 2> {
  const deps = { ...defaults, ...overrides };
  const publisher = env["CHROME_STORE_PUBLISHER_ID"];
  const account = env["CHROME_STORE_SERVICE_ACCOUNT"];
  if (!publisher || !account) {
    deps.err("環境変数 CHROME_STORE_PUBLISHER_ID と CHROME_STORE_SERVICE_ACCOUNT が要る（docs/operations/browser-extension-store.md の「AI が提出するための 1 回だけの支度」）");
    return 2;
  }
  const hidden = [account, encodeURIComponent(account), publisher];
  const mask = (text: string) => hidden.reduce((masked, value) => masked.replaceAll(value, "（伏せた値）"), text);
  try {
    const token = accessToken(deps.gcloud, account, scope === "write" ? SCOPE : `${SCOPE}.readonly`);
    hidden.unshift(token);
    await body(openStore(deps, publisher, token), (line) => deps.out(mask(line)));
    return 0;
  } catch (error) {
    deps.err(mask(error instanceof Error ? error.message : String(error)));
    return 1;
  }
}
