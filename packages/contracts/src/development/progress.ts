import { z } from "zod";
import { idOf } from "../ids.ts";
import { utcDateTime } from "../values.ts";

// 進みのカード（docs/nd-factory/detail/development-start.md の「進みのカード」）の形。コマンド development progress が結果の最後の 1 行に出し、フロントが会話の中に描く

/** カードの行。並びは、進む順 */
export const DEVELOPMENT_PROGRESS_KINDS = ["repository", "project", "documents", "ndf", "issues", "session", "plan"] as const;
export type DevelopmentProgressKind = (typeof DEVELOPMENT_PROGRESS_KINDS)[number];

/** 本人が操作するまで進まない状態 */
const WAITING_STATES = ["missing", "create_project", "choose_project", "confirm", "begin", "merge", "reopen"] as const;
/** 本人を待たない状態。working は、次に動くのが AI。starting・running・stopped・deleted はセッション、planned・started・unread は計画だけが使う */
const OTHER_STATES = ["not_started", "working", "failed", "done", "not_needed", "starting", "running", "stopped", "deleted", "planned", "started", "unread"] as const;

const developmentProgressState = z.enum([...WAITING_STATES, ...OTHER_STATES]);
export type DevelopmentProgressState = z.infer<typeof developmentProgressState>;
export const isWaitingForPerson = (state: DevelopmentProgressState): boolean => (WAITING_STATES as readonly DevelopmentProgressState[]).includes(state);

const text = z.string().min(1);
/** 開けるもの。フロントの中の行き先は、URL でなく ID で持つ */
const developmentProgressLink = z.discriminatedUnion("to", [
  z.strictObject({ to: z.literal("github"), url: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }), text }),
  z.strictObject({ to: z.literal("project"), project_id: idOf("prj"), text }),
  z.strictObject({ to: z.literal("session"), machine_id: idOf("mch"), session_id: idOf("ses"), text }),
]);
export type DevelopmentProgressLink = z.infer<typeof developmentProgressLink>;

const developmentProgressRow = z.strictObject({ kind: z.enum(DEVELOPMENT_PROGRESS_KINDS), state: developmentProgressState, links: z.array(developmentProgressLink) });
export type DevelopmentProgressRow = z.infer<typeof developmentProgressRow>;

export const developmentProgressCard = z.strictObject({
  card: z.literal("development_progress"),
  /** 状態を読んだ時刻。会話に残るカードは、後から変わらない */
  at: utcDateTime,
  rows: z.array(developmentProgressRow).length(DEVELOPMENT_PROGRESS_KINDS.length).refine((rows) => DEVELOPMENT_PROGRESS_KINDS.every((kind, i) => rows[i]?.kind === kind)),
});
export type DevelopmentProgressCard = z.infer<typeof developmentProgressCard>;
