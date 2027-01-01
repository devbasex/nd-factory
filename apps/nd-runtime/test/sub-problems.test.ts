import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionQueue } from "@nd-factory/contracts/rows/local";
import { type SubProblem, subProblemCode } from "@nd-factory/contracts/rows/local/sub-patrols";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createRefusalNotices } from "../src/refusal-notices.ts";
import { SUB_PROBLEM_REASONS, tellSubProblems } from "../src/sub-problems.ts";

// サブリポジトリを取得か計画へ加えられない理由の、会話への知らせ（#3684）。理由の残し方は session-script-clone・ndf-setting-pull-git が見る

const SESSION = "ses_0190a0b0-0000-7000-8000-0000000000c1";
const problem = (over: Partial<SubProblem> = {}): SubProblem => ({ repository: "acme/docs", code: "clone_failed", at: "2026-12-14T09:30:00.000Z", ...over });

let root: string;
let sent: string[];
let open: boolean;
let notices: ReturnType<typeof createRefusalNotices>;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-sub-problems-"));
  [sent, open] = [[], true];
  const sendToOrganizer = async (_id: string, text: string) => {
    if (open) sent.push(text);
    return open;
  };
  notices = createRefusalNotices({ dir: root, reasons: SUB_PROBLEM_REASONS, sendToOrganizer, now: () => 1_000, logger: { warn: () => undefined } });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const tell = async (...sub_problems: SubProblem[]) => await tellSubProblems(new Map([[SESSION, { sub_problems } as unknown as SessionQueue]]), notices.tell);

it.each(subProblemCode.options)("%s は、どのサブリポジトリのことかと、次にすることを 1 つ添えて会話へ出す", async (code) => {
  await tell(problem({ code }));
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("acme/docs");
  expect(sent[0]).toContain(`理由のコードは ${code}`);
  expect(sent[0]!.split("次にすること: ")).toHaveLength(2);
});

it("続いている理由は 1 回だけ知らせ、直った後にまた起きたら、もう一度知らせる。フロントの断りの欄には重ねて出さない", async () => {
  await tell(problem());
  await tell(problem());
  expect(sent).toHaveLength(1);
  await tell(problem({ at: "2026-12-15T09:30:00.000Z" }));
  expect(sent).toHaveLength(2);
  expect(notices.unreported()).toEqual([]);
});

it("会話へ置けなかった理由は、次に読んだときに知らせる", async () => {
  open = false;
  await tell(problem(), problem({ repository: "acme/api" }));
  open = true;
  await tell(problem(), problem({ repository: "acme/api" }));
  expect(sent).toHaveLength(2);
});
