// 失敗の種類の名前。例外の文は環境の値を含み得るので、知らせる文には名前だけを使う
export function errorName(e: unknown): string {
  return e instanceof Error ? e.name : "unknown";
}
