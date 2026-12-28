import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page, Response } from "@playwright/test";

// 確かめの証拠（verification-browser.md の「証拠の残し方」）。
// - スクリーンショットはフロントの起点の上でだけ撮り、サインインのページでは撮らない
// - API の応答は、spec が名前を挙げた操作の状態コードと本文だけを残す。要求のヘッダーと本文、利用者プールと GitHub との通信は残さない。
//   1 回だけ返す秘密を含む操作は、状態コードだけにする
// - 置き場はリポジトリの外。共有文書へまとめてオーナーに渡すのはオーガナイザーが行う

/** 操作ごとに残すもの。status は状態コードだけ */
export type Keep = "body" | "status";

type Entry = { op: string; status: number; body?: unknown };

/** 確かめで作るものの名前の接頭辞。変える・消すのは、これが付いたものだけにする */
const VERIFY_PREFIX = "ndf-verify-";

/** 接頭辞の付いた名前。前の確かめの残りと見分けるため、時刻を足す */
export function verifyName(label: string, nowMs: number): string {
  return `${VERIFY_PREFIX}${label}-${new Date(nowMs).toISOString().replace(/[-:.TZ]/g, "")}`;
}

/** 確かめで作ったものの名前か */
export const isVerifyName = (name: string): boolean => name.startsWith(VERIFY_PREFIX);

/** 変える・消す前に呼ぶ。接頭辞が無ければ止める */
export function assertVerifyName(name: string): void {
  if (!isVerifyName(name)) throw new Error(`接頭辞 ${VERIFY_PREFIX} の無いものは変えない`);
}

export class Evidence {
  private readonly entries: Entry[] = [];
  // 本文を読み終える前に書かないよう、読みを待つ
  private readonly reading: Promise<void>[] = [];
  private shots = 0;

  readonly dir: string;
  private readonly appUrl: string;
  private readonly apiUrl: string;

  private constructor(dir: string, appUrl: string, apiUrl: string) {
    this.dir = dir;
    this.appUrl = appUrl;
    this.apiUrl = apiUrl;
  }

  /** 置き場を作る。dir が無ければ、持ち主だけが読める一時の場所に作る */
  static async create(appUrl: string, apiUrl: string, dir?: string): Promise<Evidence> {
    if (dir === undefined) return new Evidence(await mkdtemp(join(tmpdir(), "nd-verify-evidence-")), appUrl, apiUrl);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return new Evidence(dir, appUrl, apiUrl);
  }

  /** 名前を挙げた操作の応答を残し始める */
  watch(page: Page, keep: Readonly<Record<string, Keep>>): void {
    const api = new URL(this.apiUrl);
    page.on("response", (res: Response) => {
      const url = new URL(res.url());
      const op = url.pathname.split("/").slice(-2).join(".");
      if (url.origin !== api.origin || res.request().method() !== "POST" || !Object.hasOwn(keep, op)) return;
      const entry: Entry = { op, status: res.status() };
      this.entries.push(entry);
      if (keep[op] !== "body") return;
      this.reading.push(
        res.json().then(
          (body: unknown) => void (entry.body = body),
          () => void (entry.body = null),
        ),
      );
    });
  }

  /** ページを撮る。フロントの起点の外と、サインインのページでは撮らない */
  async screenshot(page: Page, label: string): Promise<string> {
    if (new URL(page.url()).origin !== new URL(this.appUrl).origin) throw new Error("フロントの起点の外では撮らない");
    if ((await page.locator('[data-state="signin"]').count()) > 0) throw new Error("サインインのページでは撮らない");
    this.shots += 1;
    const file = join(this.dir, `${String(this.shots).padStart(2, "0")}-${label.replace(/[^a-z0-9-]/gi, "_")}.png`);
    await page.screenshot({ path: file, fullPage: true });
    return file;
  }

  /** 残した応答を api.json に書く */
  async save(): Promise<string> {
    await Promise.all(this.reading);
    const file = join(this.dir, "api.json");
    await writeFile(file, `${JSON.stringify(this.entries, null, 2)}\n`, { mode: 0o600 });
    return file;
  }
}
