// API の関数の時間の値の正本（docs/specifications/login-unlink-and-session-guards.md の「解除の予約とリースの長さ」）。
// infra のスタックはこの functionTimeoutSeconds で API の関数のタイムアウトを指定し（infra/test/app-stack.test.ts で照らす）、
// core はここから冪等キーのリースの長さ（IDEMPOTENCY_LEASE_MS）と、ログインの連携の解除の実行のリースの長さ（LOGIN_DELETE_LEASE_MS）を導く。
// 読み手は値を写さず、この定数を参照する
export const API_FUNCTION_TIMING = {
  // API の関数（経路の Lambda）のタイムアウト
  functionTimeoutSeconds: 10,
  // 署名した AWS の要求が、署名の時刻から AWS に届かなければ拒まれるまでの長さ（Signature Version 4 の 5 分）
  signedRequestMaxAgeSeconds: 300,
  // 処理の余裕。AWS が受け付けた要求の処理を終えるまでの長さに当てる（設計の前提 P1）
  processingMarginSeconds: 60,
  // 時計のずれの余裕。リースを引き継ぐ実行の時計が AWS の時計より進んでいる分に当てる（設計の前提 P2）。処理の余裕と兼ねない
  clockSkewMarginSeconds: 60,
} as const;
