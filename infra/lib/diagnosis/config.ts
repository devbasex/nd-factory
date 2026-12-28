// 診断の関数が、スタック（diagnosis-function.ts）から 1 つの環境変数で受ける値。関数に束ねるので、CDK に依存しない

export const DIAGNOSIS_CONFIG_ENV = "DIAGNOSIS_CONFIG";

export type DiagnosisConfig = {
  // 設置の名前の頭（<prefix>-<environment>-）。関数の名前から除いて返す
  readonly namePrefix: string;
  // 失敗と状態を変える操作を読むロググループ
  readonly functionGroups: readonly string[];
  // 読み取りの量を読むロググループ（HTTP API の要求を受ける関数）
  readonly requestGroups: readonly string[];
  // この設置のロググループの名前の頭
  readonly groupPrefixes: readonly string[];
  readonly appStack: string;
  // フロントの置き場の、アプリのスタックでの論理 ID の頭
  readonly webBucketId: string;
  readonly callsTable: string;
};
