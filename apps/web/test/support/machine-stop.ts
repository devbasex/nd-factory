import type { ListRow } from "../../src/app/operations.ts";

// 休ませた PC の machines.list の stop

type Stop = ListRow<"machines.list">["stop"];
type Reported = NonNullable<Stop["reported"]>;

export const STOPPED_AT = "2026-01-02T12:30:00.000Z";
export const RESTED_SESSION = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401" as Reported["mark"]["sessions"][number];

type Over = { mark?: Partial<Reported["mark"]>; progress?: Reported["progress"]; wanted?: Stop["wanted"] };

export const stopOf = ({ mark = {}, progress = null, wanted = null }: Over = {}): Stop => ({
  supported: true,
  quit_supported: true,
  reported: { mark: { kind: "rest", generation: 7, stopped_at: STOPPED_AT, from: "front", sessions: [RESTED_SESSION], phase: "stopped", left: [], ...mark }, progress, received_at: STOPPED_AT },
  wanted,
});
