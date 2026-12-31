import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { itemWith, okItem, okList } from "../operation.ts";
import { heldAccountGroupRef } from "../rows/account-groups.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { SECRET_TRANSFER_ENTRIES_MAX, secretTransferEntry, secretTransferRequestTarget } from "../rows/local.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { list, one, PROJECT_A, uuid } from "./samples.ts";

// F44: PC の認証情報の転送の確定（#1505。docs/nd-factory/secret-transfer.md の「値の届け方」「操作と行」）。確定するのも読むのも、マシンの持ち主本人のログインだけ。
// 確定は候補ごとの登録先（置き場・アカウントグループ・名前・渡すプロジェクト・渡し方・置き換えるか）と用途だけを持ち、値の欄を形の上で持たない。
// 値はマシンの nd ランタイムが確定の後に読み、受け取りの関数へ送る
const { read, human } = ownedBy("#1505");

const MACHINE = `mch_${uuid(0xe701)}`;
const SCAN = `scn_${uuid(0xe902)}`;
const TRANSFER = (n: number): string => `stf_${uuid(0xea00 + n)}`;

// フロントに出す候補 1 件。account_group は利用者の置き場の登録先で、本人のログインにだけ返す（ミッションのセッションの AI に、ほかのグループが在ることを見せない）
const transferEntry = z.strictObject({ ...secretTransferEntry.shape, account_group: heldAccountGroupRef.optional() });
type TransferEntry = z.infer<typeof transferEntry>;
// フロントに出す確定 1 回。expired は、マシンが期限までに値を送らなかった確定
const transfer = z.strictObject({
  transfer_id: idOf("stf"),
  machine_id: idOf("mch"),
  scan_id: idOf("scn"),
  state: z.enum(["confirmed", "delivered", "expired"]),
  entries: z.array(transferEntry).max(SECRET_TRANSFER_ENTRIES_MAX),
  created_at: at,
  deliver_by: at,
  delivered_at: at.nullable(),
});
type Transfer = z.infer<typeof transfer>;

// 見本の場所は、探す場所の一覧（secret-sources.json）に無い作り物にする（secret-scans.ts と同じ）
const ENTRIES: TransferEntry[] = [
  {
    target: { candidate: 0, holder: "user", team_id: null, name: "ACME_API_TOKEN", project_ids: [PROJECT_A], delivery: "ask", replace: false },
    kind: "env",
    location: "~/.config/acme/env.sh",
    source_name: "ACME_API_TOKEN",
    result: { status: "registered", reason: null, secret_id: `sec_${uuid(0xf501)}` },
    account_group: "default",
  },
  {
    target: { candidate: 1, holder: "user", team_id: null, name: "AWS_CONFIG_FILE", project_ids: [PROJECT_A], delivery: "always", replace: true },
    kind: "file",
    location: "~/.config/acme/aws-config",
    source_name: "AWS_CONFIG_FILE",
    result: { status: "refused", reason: "value_too_long", secret_id: null },
    account_group: "default",
  },
];

const transferOf = (n: number, over: Partial<Transfer>): Transfer => ({
  transfer_id: TRANSFER(n),
  machine_id: MACHINE,
  scan_id: SCAN,
  state: "delivered",
  entries: ENTRIES,
  created_at: "2026-01-03T00:01:00.000Z",
  deliver_by: "2026-01-03T00:11:00.000Z",
  delivered_at: "2026-01-03T00:01:05.000Z",
  ...over,
});
const waiting = (entries: TransferEntry[]): TransferEntry[] => entries.map((entry) => ({ ...entry, result: null }));

// 確定の入力。送るのはフロントに出した行の明示だけで、探した結果の候補の番号で指す
const FIELDS = z.strictObject({ scan_id: idOf("scn"), entries: z.array(secretTransferRequestTarget).min(1).max(SECRET_TRANSFER_ENTRIES_MAX) });

// 確定を読む操作。委任には、403 でなく 404 を返す（secret-transfer.md の「守ること」）
export const SECRET_TRANSFERS_HIDDEN_FROM_DELEGATION = ["secret_transfers.list"] as const;

export const SECRET_TRANSFER_OPERATIONS = [
  // マシン 1 台の、期限の内の確定と候補ごとの結果（新しい順）
  read("secret_transfers.list", ["F44"], {
    item: z.strictObject({ machine_id: idOf("mch") }),
    result: okList(transfer),
    rowId: "transfer_id",
    examples: {
      normal: [list([transferOf(1, {})])],
      edge: [list([transferOf(2, { state: "confirmed", entries: waiting(ENTRIES), delivered_at: null })]), list([])],
    },
  }),
  // 選んだ候補を確定する。マシンはこの後に、確定した候補の値だけを読んで送る
  human("secret_transfers.create", ["F44"], "secret_transfers.list", IDEMPOTENT, {
    fields: FIELDS,
    item: itemWith(FIELDS, { machine_id: idOf("mch"), idempotency_key: uuidValue }),
    sameTarget: ["machine_id"],
    // runtime_outdated: PC の nd ランタイムが転送を扱えない。repo_not_in_project: 渡すプロジェクトに、リポジトリを 1 つも登録していない。not_copyable: 「写す」でない候補か、無い候補の番号を指した。
    // description_required: 名前がツールのものでも置き換えでもない候補に、用途が無い。description_looks_secret: 用途に、秘密の値の形の文字がある。
    // account_group_required: 2 つ以上の人が、利用者の置き場の候補に登録先のアカウントグループを指していない。feature_disabled: トグル account_groups が Off なのに指した。
    // 探した結果が無いか期限を過ぎたときは state_mismatch
    reasons: [
      { code: "runtime_outdated", status: 409, when: "always", ground: "wait" },
      { code: "repo_not_in_project", status: 409, when: "always", ground: "wait" },
      { code: "not_copyable", status: 400, when: "always", ground: "corruption" },
      { code: "description_required", status: 400, when: "always", ground: "corruption" },
      { code: "description_looks_secret", status: 400, when: "always", ground: "visibility" },
      { code: "account_group_required", status: 400, when: "always", ground: "corruption" },
      FEATURE_DISABLED,
    ],
    result: okItem(transfer),
    examples: { normal: [one(transferOf(3, { state: "confirmed", entries: waiting(ENTRIES), delivered_at: null }))], edge: [] },
  }),
] as const;
