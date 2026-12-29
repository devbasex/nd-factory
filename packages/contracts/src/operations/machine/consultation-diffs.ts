import { z } from "zod";
import { idOf } from "../../ids.ts";
import { CONSULTATION_DIFF_BYTES_MAX, consultationDiff, diffBytes } from "../../rows/local.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#819");

export const CONSULTATION_DIFFS_OPERATIONS = [
  // 相談の push していない差分。本文とパスは記録に残さない
  self("machine", "machine.consultation_diffs.create", "write", { ...PERIODIC, auditKeys: ["machine_id", "session_id"] }),
] as const;

// ---- 相談の、push していない差分（#819。work-repository.md の「書く前の差分」） ----

// diff が null なら、push していないコミットが無い（サーバーは前の差分を消す）。generation は、送ったときのセッションの世代
export const consultationDiffsRequest = z
  .strictObject({ session_id: idOf("ses"), diff: consultationDiff.nullable() })
  .refine((r) => r.diff === null || diffBytes(r.diff.files) <= CONSULTATION_DIFF_BYTES_MAX, { message: `差分の本文は ${CONSULTATION_DIFF_BYTES_MAX} バイトまで` });
// closed は、このマシンに無いセッションか、相談でないセッション。何も変えない
export const consultationDiffsResponse = z.strictObject({ result: z.enum(["recorded", "closed"]), request_interval_seconds: requestIntervalSeconds });
