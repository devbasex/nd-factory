import { PC_CAUSES, PC_DIAGNOSIS_END, PC_DIAGNOSIS_START } from "@nd-factory/contracts/pc-diagnosis";

/**
 * 貼り付けた文から、セッションへ渡す分だけを取り出す。範囲の外には、ターミナルのプロンプトの利用者と PC の名前が出ていることが多いので渡さない。
 * 2 回分を貼り付けたら後の方を取り、原因の番号だけなら原因の文を足す。どちらでもなければ null
 */
export function readDiagnosis(pasted: string): string | null {
  const end = pasted.lastIndexOf(PC_DIAGNOSIS_END);
  const start = end < 0 ? -1 : pasted.lastIndexOf(PC_DIAGNOSIS_START, end);
  if (start >= 0) return pasted.slice(start, end + PC_DIAGNOSIS_END.length);
  // スマートフォンの日本語のキーボードでは、全角で入ることがある
  const code = pasted.normalize("NFKC").trim().toUpperCase();
  const found = PC_CAUSES.find((one) => one.code === code);
  return found === undefined ? null : `原因の番号: ${found.code} ${found.cause}`;
}
