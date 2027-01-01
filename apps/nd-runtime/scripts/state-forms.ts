import { machineStopMark } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { savedAcceptanceLists } from "../src/acceptance-tests.ts";
import { fileSchema as approvalAnswers } from "../src/approval-answers.ts";
import { detachRecord } from "../src/detach-record.ts";
import { choicesSchema } from "../src/dev-containers.ts";
import { localEnvLedger } from "../src/local-env/ledger.ts";
import { localEnvRecord } from "../src/local-env/records.ts";
import { localEnvSession } from "../src/local-env/sessions.ts";
import { ownService } from "../src/own-service.ts";
import { runningRecord } from "../src/pc-stops.ts";
import { recordsFile as queueAdds } from "../src/queue-adds.ts";
import { receiptsSchema } from "../src/release-receipts.ts";
import { partRecord } from "../src/runtime-container.ts";
import { updateMarker } from "../src/runtime-update.ts";
import { waiting } from "../src/session-carry-wait.ts";
import { savedTitlesFile } from "../src/session-queues.ts";
import { runtimeStateSchema } from "../src/state.ts";
import { pauseLog } from "../src/status.ts";
import { cursorSchema } from "../src/storage-log.ts";
import { savedSchema as storageAlert } from "../src/storage-notices.ts";

// 状態ディレクトリに残す JSON の形。データの形の番号の上げ忘れを見つける元にする（build-data-forms.ts）。
// ファイルを足したら、ここか UNCHECKED_STATE_FILES に足す（test/data-forms.test.ts が落とす）

export const STATE_FORMS: Readonly<Record<string, z.ZodType>> = {
  "acceptance-tests.json": savedAcceptanceLists,
  "approval-answers.json": approvalAnswers,
  "detach.json": detachRecord,
  "dev-containers.json": choicesSchema,
  "issue-titles.json": savedTitlesFile,
  "local-env-sessions.json": z.array(localEnvSession),
  "local-env-storage.json": localEnvLedger,
  "local-envs.json": z.array(localEnvRecord),
  "own-service.json": ownService,
  "pause-log.json": pauseLog,
  "queue-adds.json": queueAdds,
  "release-receipts.json": receiptsSchema,
  "paused-sessions.json": runningRecord,
  "running-sessions.json": runningRecord,
  "runtime-container.json": partRecord,
  "session-carry-wait.json": waiting,
  "state.json": runtimeStateSchema,
  "stop.json": machineStopMark,
  "storage/alert.json": storageAlert,
  "storage/log-sent.json": cursorSchema,
  "update.json": updateMarker,
};

/** 名前が .json のファイルのうち、番号の対象にしないものと、その理由 */
export const UNCHECKED_STATE_FILES: Readonly<Record<string, string>> = {
  "approvals-status.json": "コンテナの中継の置き場にあり、状態ディレクトリに残さない",
  "container.json": "コンテナの中継の置き場にある",
  "front-records.json": "診断のログに残した照らしの記録の ID だけで、読めなければ、受け取ったと返す前の記録がもう 1 行残りうるだけである",
  "handoffs.json": "会話の引き継ぎの置き場にあり、状態ディレクトリに残さない",
  "last-candidates.json": "セッションの間だけの中継の置き場にある",
  "ndf-flag-names.json": "最後に読んだフラグの名前の写しで、読めなければ読み直す",
  "outdated.json": "最小の版の文字列 1 つだけで、読めなければ無いものとして扱う",
  "refusal-notices.json": "断られたことを会話へ知らせた印だけで、読めなければ同じ知らせがもう 1 回届くだけである",
  "reserve.json": "予備のファイルの場所 1 つだけで、読めなければ探し直す",
  "runtime-status.json": "nd-runtime status が見せる今の様子で、常駐が書き直し続ける",
  "secrets.json": "セッションのコンテナのメモリの上にあり、状態ディレクトリに残さない",
  "settings.json": "Claude Code の設定のファイルで、形は Claude Code が決める",
  "workspace-sizes.json": "コンテナの中の大きさの最後の値だけで、読めなければ無いものとして扱い、次に頼まれたときに測り直す",
};
