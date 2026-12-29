import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, type AfterChange, okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { authPublicKey } from "../rows/local/ndf-auths.ts";
import { browserPresenceState, localBrowserName, localBrowserOrigins, localBrowserOs } from "../rows/users.ts";
import { at, version } from "./fields.ts";
import { IDEMPOTENT, ownedBy, PERIODIC } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, MACHINE, one, uuid } from "./samples.ts";

// F2: アカウントに登録した手元の Chrome（docs/nd-factory/local-browser.md の「接続の保存」）。利用者ごとに持ち、見えるのも書けるのも本人のログインだけ。
// どの操作も、フィーチャートグル local_browser が Off の間は 404 feature_disabled で断る
const { read, human } = ownedBy("#2206");

const browserRow = z.strictObject({
  local_browser_id: idOf("lbr"),
  name: localBrowserName,
  os: localBrowserOs,
  public_key: authPublicKey,
  origins: localBrowserOrigins,
  created_at: at,
  // まだつないでいなければ null
  last_used_at: at.nullable(),
  version,
});
type BrowserRow = z.infer<typeof browserRow>;

const browser = (n: number, over: Partial<BrowserRow>): BrowserRow => ({
  local_browser_id: `lbr_${uuid(0xf800 + n)}`,
  name: "macOS の Chrome",
  os: "macos",
  public_key: `B${String(n).repeat(86)}`,
  origins: [],
  created_at: "2026-01-01T00:00:00.000Z",
  last_used_at: null,
  version: 1,
  ...over,
});

// 一覧の行。presence は、その Chrome でフロントを開いているか（開いていなければ closed）。chosen_connection_id は、本人がこの Chrome でつなぐと選び、まだ待っている接続
const listedRow = z.strictObject({ ...browserRow.shape, presence: z.enum([...browserPresenceState.options, "closed"]), chosen_connection_id: idOf("bcn").nullable() });
const listed = (row: BrowserRow, over: Partial<z.infer<typeof listedRow>> = {}): z.infer<typeof listedRow> => ({ ...row, presence: "closed", chosen_connection_id: null, ...over });
const PLACE = { machine_id: MACHINE, session_id: `ses_${uuid(0xe401)}`, connection_id: `bcn_${uuid(0xbc01)}` };

const BROWSERS = [browser(1, { origins: ["https://staging.example.com"], last_used_at: "2026-01-02T00:00:00.000Z" }), browser(2, { name: "Windows の Chrome", os: "windows" })];
// 登録で作る行（k 件目の成功の結果と、一覧の k 件目の見本が同じ ID を持つ）
const CREATED = Array.from({ length: AFTER_ROWS }, (_, k) => browser(k + 3, {}));
const CHANGED = Object.fromEntries([...BROWSERS, ...CREATED].map((row): [string, AfterChange] => [row.local_browser_id, { row: { ...listed(row), name: "acme の Chrome", version: row.version + 1 } }]));

const target = { local_browser_id: idOf("lbr") };
const reasons = [FEATURE_DISABLED];

// 登録した Chrome の名前と許したオリジンは、委任には在ることも見せない
export const LOCAL_BROWSERS_HIDDEN_FROM_DELEGATION = ["local_browsers.list"] as const;

export const LOCAL_BROWSER_OPERATIONS = [
  read("local_browsers.list", ["F2"], {
    item: z.strictObject(pageItem),
    result: okList(listedRow),
    rowId: "local_browser_id",
    reasons,
    examples: { normal: [list([listed(BROWSERS[0]!, { presence: "ready" }), listed(BROWSERS[1]!)])], edge: [list([listed(browser(1, { name: "a".repeat(64) }), { presence: "in_use" }), listed(browser(2, {}), { presence: "ready", chosen_connection_id: PLACE.connection_id })])], after: { "local_browsers.create": CREATED.map((row) => listed(row)), "local_browsers.update": CHANGED } },
  }),
  // 同じ公開鍵をもう一度登録すると、今ある行を返す
  human("local_browsers.create", ["F2"], "local_browsers.list", IDEMPOTENT, {
    item: z.strictObject({ name: localBrowserName, os: localBrowserOs, public_key: authPublicKey, idempotency_key: uuidValue }),
    sameTarget: ["public_key"],
    reasons: [...reasons, { code: "local_browser_limit", status: 409, when: "always", ground: "capacity" }],
    result: okItem(browserRow),
    after: [{ read: "local_browsers.list", target: "result.item.local_browser_id" }],
    examples: { normal: CREATED.map(one), edge: [] },
  }),
  // 名前と、許したオリジンの全体を置き換える。省いた項目は今のまま。古い版は 409 version_mismatch（ほかで外したオリジンを戻さない）
  human("local_browsers.update", ["F2"], "local_browsers.list", {}, {
    item: z.strictObject({ ...target, version, name: localBrowserName.optional(), origins: localBrowserOrigins.optional() }),
    sameTarget: ["local_browser_id"],
    reasons,
    result: okItem(browserRow),
    after: [{ read: "local_browsers.list", target: "item.local_browser_id" }],
    examples: { normal: [one({ ...BROWSERS[0]!, name: "acme の Chrome", version: 2 })], edge: [] },
  }),
  // その Chrome でフロントを開いていることを、開いている間くり返し知らせ、ほかの端末で選ばれた接続を受ける。状態が ready でなければ chosen は null
  human("local_browsers.report", ["F2"], "local_browsers.list", PERIODIC, {
    item: z.strictObject({ ...target, state: browserPresenceState }),
    sameTarget: ["local_browser_id"],
    reasons,
    result: okItem(z.strictObject({ ...target, chosen: z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses"), connection_id: idOf("bcn") }).nullable() })),
    examples: { normal: [one({ local_browser_id: BROWSERS[0]!.local_browser_id, chosen: null })], edge: [one({ local_browser_id: BROWSERS[0]!.local_browser_id, chosen: PLACE })] },
  }),
  // 消した行は一覧から消えるが、見本は行を消す形を持たないので反映先を持たない
  human("local_browsers.delete", ["F2"], "local_browsers.list", {}, {
    item: z.strictObject(target),
    sameTarget: ["local_browser_id"],
    reasons,
    result: okItem(z.strictObject(target)),
    examples: { normal: [one({ local_browser_id: BROWSERS[0]!.local_browser_id })], edge: [] },
  }),
] as const;
