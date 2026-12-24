import type { ThemeSet } from "../work/theme-list.tsx";
import { containerKey } from "../local/session-list.ts";
import type { QueueProgress } from "./summary.ts";

// ミッションモードの最初のページの「考える材料」（docs/nd-factory/mission-work.md の「考える材料」）。AI を使わず、決まった規則で 1 つを選ぶ。
// 新しい読み出しは足さず、最初のページがもう読んでいるテーマの一覧とセッションのキューだけから決める。出すのはミッションモードの最初のページだけで、
// 通知・Slack・チャットモードには出さない。消したことと今日出したものは端末に覚え、回数は数えない。端末に書くのは ID と状態の時刻だけで、名前とパスは書かない

const DAY_MS = 24 * 60 * 60 * 1000;
/** 開いた Issue があるのに動いていないとみなす長さ */
const PROJECT_IDLE_MS = 7 * DAY_MS;
/** 次に考えることがあるのに変わっていないとみなす長さ */
const THEME_IDLE_MS = 14 * DAY_MS;

/**
 * 出す理由。上にあるものほど先に選ぶ。設計の (1)「渡した Issue が全部閉じた」は、渡す機能（#821）ができてから足す。
 * project_idle は (2) 自分が見られるプロジェクトで開いた Issue があるのに 7 日動いていない、theme_idle は (3) active のテーマに次に考えることがあるのに 14 日変わっていない
 */
type MaterialReason = "project_idle" | "theme_idle";

/**
 * 考える材料の 1 件。key は理由と対象の ID（「今は出さない」と今日出したものを覚える鍵）、state は対象の今の状態（最後に動いた時刻）で、変われば「今は出さない」が解ける。
 * place はプロジェクトなら開くセッションのコンテナの鍵、テーマならテーマの ID
 */
export type Material = { key: string; reason: MaterialReason; targetId: string; state: string; name: string; next: string | null; place: string };

type Theme = Pick<ThemeSet["themes"][number], "theme_id" | "name" | "status" | "next" | "updated_at" | "problem">;
type ContainerRow = { machine_id: string; session_id: string; project_id: string; repository: string };
type ProjectRow = { project_id: string; name?: string };

export type MaterialSource = {
  // 見えるチームのキューだけ（visibleQueues の値）
  queues: readonly QueueProgress[];
  containers: readonly ContainerRow[];
  projects: readonly ProjectRow[];
  // ndf-home のリポジトリのテーマ。登録していなければ空
  themes: readonly Theme[];
  now: number;
};

const keyOf = (reason: MaterialReason, targetId: string): string => `${reason}:${targetId}`;
const byOldest = (a: Material, b: Material): number => a.state.localeCompare(b.state) || a.targetId.localeCompare(b.targetId);

// (2) プロジェクトごとに、キューの終わっていない Issue と、項目と実行が最後に動いた時刻をまとめる。時刻の分からないキューが 1 つでもあれば、動いていないとは言わない
function idleProjects({ queues, containers, projects, now }: MaterialSource): Material[] {
  const byKey = new Map(containers.map((c) => [containerKey(c), c]));
  const grouped = new Map<string, { open: number; moved: (string | null)[]; place: string; repository: string }>();
  for (const queue of queues) {
    const container = byKey.get(queue.key);
    if (container === undefined) continue;
    const found = grouped.get(container.project_id) ?? { open: 0, moved: [], place: queue.key, repository: container.repository };
    if (queue.open > 0 && found.open === 0) found.place = queue.key;
    found.open += queue.open;
    if (queue.open > 0 || queue.movedAt !== null) found.moved.push(queue.movedAt);
    grouped.set(container.project_id, found);
  }
  return [...grouped].flatMap(([projectId, { open, moved, place, repository }]) => {
    if (open === 0 || moved.some((at) => at === null)) return [];
    const movedAt = (moved as string[]).reduce((a, b) => (b > a ? b : a));
    if (now - Date.parse(movedAt) < PROJECT_IDLE_MS) return [];
    const name = projects.find((p) => p.project_id === projectId)?.name ?? repository;
    return [{ key: keyOf("project_idle", projectId), reason: "project_idle" as const, targetId: projectId, state: movedAt, name, next: null, place }];
  });
}

// (3) paused と done のテーマ、中身を読めないテーマ、次に考えることの無いテーマは対象にしない
function idleThemes({ themes, now }: MaterialSource): Material[] {
  return themes.flatMap((theme) => {
    if (theme.status !== "active" || theme.problem !== null || theme.theme_id === null || theme.next === null || theme.updated_at === null) return [];
    if (now - Date.parse(theme.updated_at) < THEME_IDLE_MS) return [];
    return [{ key: keyOf("theme_idle", theme.theme_id), reason: "theme_idle" as const, targetId: theme.theme_id, state: theme.updated_at, name: theme.name, next: theme.next, place: theme.theme_id }];
  });
}

/** 出してよい候補を、選ぶ順に並べる。理由の順に、同じ理由の中では長く動いていないものから */
export function materialCandidates(source: MaterialSource): Material[] {
  return [...idleProjects(source).sort(byOldest), ...idleThemes(source).sort(byOldest)];
}

/**
 * 端末に覚えること。shown は今日（利用者の時刻帯の日付）出したものの鍵で、1 日に 1 つまでにする。dismissed は「今は出さない」を押した鍵と、押したときの状態。
 * 回数は数えない
 */
export type MaterialMemory = { shown: { day: string; key: string } | null; dismissed: Readonly<Record<string, string>> };

/** @internal */
export const NO_MEMORY: MaterialMemory = { shown: null, dismissed: {} };

/** 覚えておく「今は出さない」の数。超えたら古いものから捨てる */
const DISMISSED_MAX = 200;

const isDismissed = (memory: MaterialMemory, material: Material): boolean => memory.dismissed[material.key] === material.state;

/**
 * 今日出す 1 つと、覚え直す値。今日もう出していれば、その同じものだけを出し（消したか状態が変わればその日は出さない）、まだなら最初の候補を出して覚える。
 * 候補が無ければ何も出さず、今日の分も使わない
 */
export function pickMaterial(candidates: readonly Material[], memory: MaterialMemory, today: string): { material: Material | null; memory: MaterialMemory } {
  if (memory.shown !== null && memory.shown.day === today) {
    const key = memory.shown.key;
    const same = candidates.find((c) => c.key === key && !isDismissed(memory, c)) ?? null;
    return { material: same, memory };
  }
  const first = candidates.find((c) => !isDismissed(memory, c)) ?? null;
  return { material: first, memory: first === null ? memory : { ...memory, shown: { day: today, key: first.key } } };
}

/** 「今は出さない」。同じ対象の同じ理由は、状態が変わるまで出さない */
export function dismissMaterial(memory: MaterialMemory, material: Material): MaterialMemory {
  const kept = Object.entries(memory.dismissed).filter(([key]) => key !== material.key);
  return { ...memory, dismissed: Object.fromEntries([...kept.slice(-(DISMISSED_MAX - 1)), [material.key, material.state]]) };
}

/** 利用者の時刻帯の日付（YYYY-MM-DD）。時刻帯が正しくなければ UTC で数える */
export function dayOf(now: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return new Date(now).toISOString().slice(0, 10);
  }
}

// 端末に覚える値。見え方だけの値で ID と時刻のほかを含まないので、モードと同じく localStorage に置き、サインアウトでも消さない
/** @internal */
export const MATERIAL_KEY = "nd-material";
/** 設定で全部を止めたか @internal */
export const MATERIAL_OFF_KEY = "nd-material-off";

type MemoryStorage = Pick<Storage, "getItem" | "setItem">;

const isRecordOfStrings = (value: unknown): value is Record<string, string> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((v) => typeof v === "string");

/** 覚えた値。無い・読めない・形の違う値は、何も覚えていないことにする */
export function readMemory(storage: () => MemoryStorage): MaterialMemory {
  try {
    const raw = JSON.parse(storage().getItem(MATERIAL_KEY) ?? "null") as { shown?: unknown; dismissed?: unknown } | null;
    if (raw === null || typeof raw !== "object") return NO_MEMORY;
    const shown = raw.shown as { day?: unknown; key?: unknown } | null | undefined;
    return {
      shown: shown != null && typeof shown.day === "string" && typeof shown.key === "string" ? { day: shown.day, key: shown.key } : null,
      dismissed: isRecordOfStrings(raw.dismissed) ? raw.dismissed : {},
    };
  } catch {
    return NO_MEMORY;
  }
}

export function writeMemory(storage: () => MemoryStorage, memory: MaterialMemory): void {
  try {
    storage().setItem(MATERIAL_KEY, JSON.stringify(memory));
  } catch {
    // 書けない端末（プライベートの窓など）では、開いている間だけ覚える
  }
}
