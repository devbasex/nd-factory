import { z } from "zod";
import { idOf } from "../ids.ts";
import { itemWith, okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { secretScanState, secretTransferPlan, type SecretTransferPlan } from "../rows/local.ts";
import { candidateOf, SECRET_CANDIDATES_MAX, secretCandidate } from "../secret-sources.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { list, one, PROJECT_A, uuid } from "./samples.ts";

// F44: PC の認証情報の候補を探す（#1505。docs/nd-factory/secret-transfer.md の「操作と行」）。依頼するのも読むのも、マシンの持ち主本人のログインだけ。
// 探すのはマシンの nd ランタイムで、候補は名前・種類・場所・大きさ・推す扱いだけを持ち、値の欄を形の上で持たない
const { read, human } = ownedBy("#1505");

const MACHINE = `mch_${uuid(0xe701)}`;
const SCAN = (n: number): string => `scn_${uuid(0xe900 + n)}`;

// 探す依頼 1 回と、マシンが返した候補。マシンが返すまでは candidates が空で scanned_at が null。
// plan は「ndf-home」のセッションの AI の案で、セッションの中のコマンドで探した結果だけが持つ（無ければ null）。フロントは案を初期値に出し、人が確定する。
// plan_id は setting_plans.apply で確定する設定の案の ID。前の版が探した結果の行に書いた案では null で、secret_transfers.create で確定する。もう確定した設定の案は plan に出さない
const scan = z.strictObject({
  scan_id: idOf("scn"),
  machine_id: idOf("mch"),
  state: secretScanState,
  candidates: z.array(secretCandidate).max(SECRET_CANDIDATES_MAX),
  scanned_at: at.nullable(),
  plan: secretTransferPlan.extend({ plan_id: idOf("spl").nullable() }).nullable(),
  created_at: at,
  expires_at: at,
});
type Scan = z.infer<typeof scan>;

// 見本の場所は、探す場所の一覧（secret-sources.json）に無い作り物にする。一覧の値と同じだと、見本を外した本番の束にも同じ文字列が残る
const CANDIDATES = [
  candidateOf({ name: "ACME_API_TOKEN", kind: "env", location: "~/.config/acme/env.sh", bytes: null, reason: "secret_suffix" }),
  candidateOf({ name: "AWS_CONFIG_FILE", kind: "file", location: "~/.config/acme/aws-config", bytes: 5_300, reason: "config_file", tool: "aws_sso" }),
  candidateOf({ name: "SSH_PRIVATE_KEY_FILE", kind: "file", location: "~/.ssh/id_ed25519", bytes: 411, reason: "ssh_key", tool: "ssh" }),
  candidateOf({ name: null, kind: "file", location: "~/.config/acme/sso-cache", bytes: null, reason: "session_login", tool: "aws_sso" }),
  candidateOf({ name: "GH_TOKEN", kind: "env", location: "~/.config/acme/env.sh", bytes: null, reason: "name_not_allowed" }),
  candidateOf({ name: "EDITOR", kind: "env", location: "~/.config/acme/env.sh", bytes: null, reason: "local_setting" }),
];

const scanOf = (n: number, over: Partial<Scan>): Scan => ({
  scan_id: SCAN(n),
  machine_id: MACHINE,
  state: "requested",
  candidates: [],
  scanned_at: null,
  plan: null,
  created_at: "2026-01-03T00:00:00.000Z",
  expires_at: "2026-01-04T00:00:00.000Z",
  ...over,
});

// AI の案の見本。「写す」の候補（0 と 1）だけを指す
const PLAN: SecretTransferPlan & { plan_id: string } = {
  plan_id: `spl_${uuid(0xf601)}`,
  session_id: `ses_${uuid(0xe801)}`,
  entries: [
    { candidate: 0, holder: "user", team_id: null, name: "ACME_API_TOKEN", project_ids: [PROJECT_A], delivery: "ask", replace: false, note: "acme の API を呼ぶ作業に使う" },
    { candidate: 1, holder: "user", team_id: null, name: "AWS_CONFIG_FILE", project_ids: [], delivery: "always", replace: false, note: "セッションで aws sso login を打つのに使う" },
  ],
  created_at: "2026-01-03T00:00:06.000Z",
};

const NO_FIELDS = z.strictObject({});

// 探した結果を読む操作。委任には、403 でなく 404 を返す（secret-transfer.md の「守ること」）
export const SECRET_SCANS_HIDDEN_FROM_DELEGATION = ["secret_scans.list"] as const;

export const SECRET_SCAN_OPERATIONS = [
  // マシン 1 台の、期限の内の探した結果（新しい順）
  read("secret_scans.list", ["F44"], {
    item: z.strictObject({ machine_id: idOf("mch") }),
    result: okList(scan),
    rowId: "scan_id",
    examples: {
      normal: [list([scanOf(2, { state: "scanned", candidates: CANDIDATES, scanned_at: "2026-01-03T00:00:05.000Z" })])],
      edge: [list([scanOf(1, {})]), list([scanOf(4, { state: "scanned", candidates: CANDIDATES, scanned_at: "2026-01-03T00:00:05.000Z", plan: PLAN })]), list([])],
    },
  }),
  // 自分の PC に、候補を探すよう依頼する。まだ返していない依頼があれば、新しく作らずにそれを返す
  human("secret_scans.create", ["F44"], "secret_scans.list", IDEMPOTENT, {
    fields: NO_FIELDS,
    item: itemWith(NO_FIELDS, { machine_id: idOf("mch"), idempotency_key: uuidValue }),
    sameTarget: ["machine_id"],
    result: okItem(scan),
    examples: { normal: [one(scanOf(3, {}))], edge: [] },
  }),
] as const;
