import { z } from "zod";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, itemWith, okItem } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { CONFIRM_ATTEMPTS_MAX, containerHostState, machineOs, registrationGuide } from "../rows/local.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { one, uuid } from "./samples.ts";

// F33: コマンド 1 つの登録（#619。machine-setup.md の「コマンド 1 つの登録」）。フロントが登録コードを作り、マシンが見つかるのを待つ。
// 登録コードと確認コードは作った 1 回だけ返す。確認コードはフロントにだけ出し、利用者がターミナルで打つ。
// ページを読み直して確認コードが消えたら、マシンが見つかった後に限って出し直せる（前の確認コードは使えなくなる）
const { read, human } = ownedBy("#619");

// フロントの進み。waiting 待っている・found 見つかった（確認コードを出す）・installing 常駐サービスを入れている・
// ready 動作環境の確認（containers で Docker の様子を見る）・expired 期限切れ・declined 端末で断った・failed 確認コードを 3 回違えた
const registrationStep = z.enum(["waiting", "found", "installing", "ready", "expired", "declined", "failed"]);

const registration = z.strictObject({
  machine_id: idOf("mch"),
  step: registrationStep,
  // 見つかった後の値
  name: z.string().min(1).max(64).nullable(),
  os: machineOs.nullable(),
  // 登録済みのマシンで打った（更新）
  update: z.boolean(),
  // 確認コードをあと何回違えてよいか
  attempts_left: z.int().min(0).max(CONFIRM_ATTEMPTS_MAX),
  // マシンが最後に知らせた Docker の様子。まだ知らせていなければ null
  containers: containerHostState.nullable(),
  // マシンの nd ランタイムが最小の版より古いか
  runtime_outdated: z.boolean(),
  expires_at: at,
});
type Registration = z.infer<typeof registration>;

const MACHINE = (n: number): string => `mch_${uuid(0xe600 + n)}`;
const reg = (n: number, over: Partial<Registration>): Registration => ({
  machine_id: MACHINE(n),
  step: "waiting",
  name: null,
  os: null,
  update: false,
  attempts_left: CONFIRM_ATTEMPTS_MAX,
  containers: null,
  runtime_outdated: false,
  expires_at: "2026-01-03T00:10:00.000Z",
  ...over,
});

// OS ごとのコマンド。macOS は shasum、Linux と WSL2 は sha256sum で照合する
const setupCommands = z.strictObject({ macos: z.string().min(1), linux: z.string().min(1) });

// フロントが利用者に見せる 6 桁の確認コード
const confirmCode = z.string().regex(/^\d{6}$/);

const NO_FIELDS = z.strictObject({});

export const MACHINE_REGISTRATION_OPERATIONS = [
  read("machine_registrations.get", ["F33"], {
    item: z.strictObject({ machine_id: idOf("mch") }),
    result: okItem(registration),
    examples: {
      normal: [one(reg(1, {})), one(reg(2, { step: "found", name: "acme-pc", os: "linux" })), one(reg(3, { step: "ready", name: "acme-mac", os: "macos", containers: "docker_unavailable" }))],
      edge: [one(reg(4, { step: "failed", name: "m".repeat(64), os: "wsl", update: true, attempts_left: 0 }))],
      after: { "machine_registrations.create": Array.from({ length: AFTER_ROWS }, (_, k) => one(reg(0x10 + k, {}))) },
    },
  }),
  human("machine_registrations.create", ["F33"], "machines.list", IDEMPOTENT, {
    fields: NO_FIELDS,
    // guide は、会話の案内から開いたときの、案内しているセッション。本人のミッションのセッションでなければ、覚えずに登録だけを進める
    item: itemWith(NO_FIELDS, { guide: registrationGuide.optional(), idempotency_key: uuidValue }),
    sameTarget: "item",
    // 登録コード・確認コード・コマンドは 1 度だけ返す。冪等の鍵の 2 回目（送り直し）は null を返す
    result: okItem(z.strictObject({ machine_id: idOf("mch"), code: z.string().min(1).nullable(), confirm_code: confirmCode.nullable(), commands: setupCommands.nullable(), expires_at: at })),
    onceOnly: ["item.code", "item.confirm_code", "item.commands"],
    after: [{ read: "machine_registrations.get", target: "result.item.machine_id" }],
    reasons: [{ code: "machine_limit_reached", when: "always", status: 409, ground: "capacity" }],
    examples: {
      normal: Array.from({ length: AFTER_ROWS }, (_, k) => ({
        ok: true,
        item: {
          machine_id: MACHINE(0x10 + k),
          code: `example-registration-code-${k + 1}`,
          confirm_code: "123456",
          commands: { macos: `nd-runtime setup --example ${k + 1}`, linux: `nd-runtime setup --example ${k + 1}` },
          expires_at: "2026-01-03T00:10:00.000Z",
        },
      })),
      edge: [],
    },
  }),
  // 見つかったマシンの確認コードを作り直す。違えた回数・登録コード・期限は変えない
  human("machine_registrations.confirm_code", ["F33"], "machine_registrations.get", IDEMPOTENT, {
    fields: NO_FIELDS,
    item: itemWith(NO_FIELDS, { machine_id: idOf("mch"), idempotency_key: uuidValue }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), confirm_code: confirmCode.nullable() })),
    onceOnly: ["item.confirm_code"],
    reasons: [{ code: "registration_not_confirming", when: "always", status: 409, ground: "corruption" }],
    examples: { normal: [one({ machine_id: MACHINE(2), confirm_code: "654321" })], edge: [] },
  }),
] as const;
