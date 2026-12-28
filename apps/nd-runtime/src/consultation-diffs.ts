import { CONSULTATION_DIFF_BYTES_MAX, CONSULTATION_DIFF_FILES_MAX, type ConsultationDiff, diffBytes } from "@nd-factory/contracts/rows/local";
import { commitSha } from "@nd-factory/contracts/values";
import { z } from "zod";
import { createSessionSender } from "./session-sender.ts";

// 相談の、push していない差分（docs/nd-factory/detail/work-repository.md の「書く前の差分」）の読み取りと送り手。差分は、相談の作業場所から
// 一時のコンテナ（session.sh の consult-diff）が作り、変わったものだけを、相談 1 つずつ API へ送る。本文とパスはログにも記録にも出さない

// consult-diff の出力。上限で切るのは diffOf
const rawDiff = z
  .strictObject({
    commit: commitSha,
    base: commitSha.nullable(),
    behind: z.boolean(),
    files: z.array(z.strictObject({ path: z.string().min(1).max(1024), change: z.enum(["added", "modified", "deleted"]), patch: z.string().nullable(), cut: z.boolean() })),
  })
  .nullable();

/** consult-diff の出力を、送る形にする。ファイルの数か本文の合計が上限を超えたら、そこで切って complete を偽にする。読めなければ undefined */
export function diffOf(stdout: string): ConsultationDiff | null | undefined {
  let parsed: z.infer<typeof rawDiff>;
  try {
    const read = rawDiff.safeParse(JSON.parse(stdout));
    if (!read.success) return undefined;
    parsed = read.data;
  } catch {
    return undefined;
  }
  if (parsed === null) return null;
  const files: ConsultationDiff["files"] = [];
  let complete = parsed.files.length <= CONSULTATION_DIFF_FILES_MAX;
  for (const { path, change, patch, cut } of parsed.files.slice(0, CONSULTATION_DIFF_FILES_MAX)) {
    const fits = complete && !cut && diffBytes([...files, { patch }]) <= CONSULTATION_DIFF_BYTES_MAX;
    if (!fits) complete = false;
    files.push({ path, change, patch: fits ? patch : null });
  }
  return { commit: parsed.commit, base: parsed.base, behind: parsed.behind, complete, files };
}

/** 送る差分の控え。相談ごとに、最後に読んだ差分と、最後に送り終えた差分を持つ（メモリ。起こし直した後に 1 回は送る。同じ中身でもサーバーは上書きするだけ） */
export function createDiffSender() {
  return createSessionSender("diff", (diff: ConsultationDiff | null): string => JSON.stringify(diff));
}
