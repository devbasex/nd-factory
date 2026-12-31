import { z } from "zod";
import { idOf } from "./ids.ts";
import { SESSION_CONTAINERS_MAX } from "./rows/local/session-containers.ts";
import { machineStorage } from "./rows/local/storage.ts";
import { utcDateTime } from "./values.ts";

// 「ステータス」パネルに届ける、所有PC を測った値の形（docs/nd-factory/detail/machine-status.md の「測った値の形」）。
// nd ランタイムが測り、中継の項目の種類 status（packages/core の RELAY_KINDS）で返す。
// - 測れなかった欄は null で、0 と見分ける。省いた欄は、その PC に無いか、nd ランタイムがまだ測らないもの
// - 載せるのは、数・大きさ・時刻・セッションの ID と、決まった語だけ。パス・プロセスの引数・セッションの名前は載せない
// - 役ごとの数・コンテナの数・A/B テストの状況は、合計にせずセッションごとに載せる。合計にすると、委任に隠すセッションの分を API が除けない

const count = z.int().min(0);
const bytes = z.int().min(0);

const memory = z.strictObject({ available_bytes: bytes, total_bytes: bytes });
// Swap を持たない所では total_bytes が 0
const swap = z.strictObject({ used_bytes: bytes, total_bytes: bytes });

/** 役。other は、どの役にも当たらない AI */
export const STATUS_ROLES = ["organizer", "butler", "referee", "worker", "other"] as const;
const roleCount = z.strictObject({ ai: count, processes: count });
const roleCounts = z.strictObject({ organizer: roleCount, butler: roleCount, referee: roleCount, worker: roleCount, other: roleCount } satisfies Record<(typeof STATUS_ROLES)[number], typeof roleCount>);
/** セッション 1 つの A/B テストの数 */
const COMPARISONS_MAX = 16;

// 動いている A/B テスト 1 つ。target は比べる対象（judge はレフェリーの判断、run はワーカー）、goal は比べる数（目標が無ければ null）、done は比べた数。
// arm は形の名前で、NDF の語のまま運び、フロントが人の言葉に直す。stopped は途中でやめた形
const comparison = z.strictObject({
  target: z.enum(["judge", "run"]),
  goal: count.nullable(),
  done: count,
  arms: z.array(z.strictObject({ arm: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), count, failed: count, stopped: z.boolean() })).max(16),
});

// ストレージの内訳から取る、セッションのコンテナの大きさ。コンテナ全体は 3 つの和で、受け手が足す
const containerSizes = z.strictObject({ work_bytes: bytes, docker_bytes: bytes, layer_bytes: bytes, measured_at: utcDateTime });
// コンテナの中で測る大きさ。1 つを測れなくても、ほかの値は載せる。sqlite_bytes は ndf_bytes の内数
const workspaceSizes = z.strictObject({ worktrees: count.nullable(), worktree_bytes: bytes.nullable(), ndf_bytes: bytes.nullable(), sqlite_bytes: bytes.nullable(), measured_at: utcDateTime });

const sessionStatus = z.strictObject({
  session_id: idOf("ses"),
  running: z.boolean(),
  // Docker のサイドカーなど、このセッションに付くコンテナの数。セッションのコンテナ自身は数えない
  attached_containers: count,
  // 止まっているセッションでは数えないので省く
  roles: roleCounts.nullable().optional(),
  // 空なら A/B テストの期間の外。省くのは、NDF が状況を知らせない版のとき
  comparisons: z.array(comparison).max(COMPARISONS_MAX).optional(),
  // 重い数値。最後に測った値と、その時刻
  container_sizes: containerSizes.nullable().optional(),
  workspace_sizes: workspaceSizes.nullable().optional(),
});

/** 測った値 1 回分 */
export const machineStatus = z.strictObject({
  // 軽い数値を測った時刻
  measured_at: utcDateTime,
  // 次に頼むまでに空ける秒数。測るのに時間がかかった PC は長くする
  next_after_seconds: z.int().min(1).max(3_600),
  cpu: z.strictObject({ used_percent: z.number().min(0).max(100), cores: z.int().min(1) }).nullable(),
  memory: memory.nullable(),
  swap: swap.nullable(),
  // Docker が仮想マシンの中で動く PC（macOS）だけにある、仮想マシンの分
  docker: z.strictObject({ memory: memory.nullable(), swap: swap.nullable() }).optional(),
  // 5 分ごとの見張りの最後の値。ここでは測り直さない
  storage: machineStorage.pick({ stage: true, free_bytes: true, total_bytes: true, measured_at: true }).nullable(),
  // どのセッションにも付かないコンテナの数。nd_factory は、そのうち nd-factory のもの
  // foreign_sessions は nd_factory の内数で、このマシンのものと見分けられないセッションに付くコンテナ（前の登録や、同じ Docker を使うほかの登録のもの）。0 なら省く
  other_containers: z.strictObject({ nd_factory: count, others: count, foreign_sessions: z.int().min(1).optional() }).nullable(),
  // セッションのコンテナ。Docker の一覧を読めなければ null
  sessions: z.array(sessionStatus).max(SESSION_CONTAINERS_MAX).nullable(),
  // 上限を超えて sessions に載せなかったセッションの数。全部を載せたら省く
  sessions_remaining: z.int().min(1).optional(),
});
export type MachineStatus = z.infer<typeof machineStatus>;

// API と MCP へ返す 1 回分（machine_status.read）。測った値から、呼んだ主体に見せないセッションの分を API が除き、残りを足したもの。
// 除いたことと、除いた数は載せない。「無い」と「測れない（null）」の見分けは、測った値と同じ
export const machineStatusReading = machineStatus.omit({ next_after_seconds: true, other_containers: true, sessions: true }).extend({
  // コンテナの数。nd_factory は、セッションのコンテナのほかの nd-factory のもの（セッションに付くコンテナを含む）
  containers: z.strictObject({ sessions: z.strictObject({ running: count, stopped: count }), nd_factory: count, others: count }).nullable(),
  // 役ごとの合計と、その和。complete が偽なら、数えられなかったセッションがある。1 つも数えられなければ null
  roles: z.strictObject({ counts: roleCounts, total: roleCount, complete: z.boolean() }).nullable(),
  // 動いている A/B テスト。空なら期間の外
  comparisons: z.array(comparison.extend({ session_id: idOf("ses") })).max(SESSION_CONTAINERS_MAX * COMPARISONS_MAX).nullable(),
  sessions: z.array(sessionStatus.omit({ comparisons: true })).max(SESSION_CONTAINERS_MAX).nullable(),
});
export type MachineStatusReading = z.infer<typeof machineStatusReading>;

/** 1 回のハートビートで渡す、測る頼み（machine_status.read の受付）の数 */
export const MACHINE_STATUS_READS_MAX = 64;

/** パネルから nd ランタイムへの頼み。測ることだけを頼み、場所やコマンドは受けない */
export const machineStatusRequest = z.strictObject({ op: z.literal("measure") });
export type MachineStatusRequest = z.infer<typeof machineStatusRequest>;
