// db-local の行（手元のマシン・接続・手元の会話・チャンク・末尾・状態・削除待ち・最終閲覧時刻）。
// 手元の会話に関わる行は、持ち主を持たず、マシンの ID だけで区切る（MACHINE#<マシン>）。ソートキーの区切りの「#」と重ならないよう、
// ラッパーの ID・コンテナの ID・エージェントの ID の形を縛る（docs/nd-factory/detail/machine-conversations.md の「会話が届くまで」）
// 行の版の読み手と書き手。今の行はどれも版 1 で、前の版を持たない（新しい行なので旧形式の補いは要らない）
// 行は領域ごとに rows/local/ の 1 ファイルに置き、ここは今ある領域をまとめて出すだけにする。領域のファイルは、このファイルを読まない。
// 新しい領域は rows/local/<領域>.ts に置いて、使う側が @nd-factory/contracts/rows/local/<領域> から読む。ここには足さない（#1915）

export * from "./local/consultations.ts";
export * from "./local/conversation-ids.ts";
export * from "./local/conversations.ts";
export * from "./local/dev-containers.ts";
export * from "./local/github-requests.ts";
export * from "./local/inputs.ts";
export * from "./local/machine-stops.ts";
export * from "./local/machines.ts";
export * from "./local/ndf-auths.ts";
export * from "./local/ndf-setting-changes.ts";
export * from "./local/ndf-settings.ts";
export * from "./local/purges.ts";
export * from "./local/registrations.ts";
export * from "./local/run-talks.ts";
export * from "./local/runtime-updates.ts";
export * from "./local/secret-checks.ts";
export * from "./local/secret-transfers.ts";
export * from "./local/receiving-keys.ts";
export * from "./local/own-issues.ts";
export * from "./local/session-carries.ts";
export * from "./local/session-containers.ts";
export * from "./local/session-editors.ts";
export * from "./local/session-handoffs.ts";
export * from "./local/session-numbers.ts";
export * from "./local/session-problems.ts";
export * from "./local/session-queues.ts";
export * from "./local/session-refusals.ts";
export * from "./local/storage.ts";
