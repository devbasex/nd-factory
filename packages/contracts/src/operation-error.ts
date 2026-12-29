// 操作の定義の誤り。モジュールの読み込みで投げる
export class OperationDefinitionError extends Error {
  override name = "OperationDefinitionError";
}
