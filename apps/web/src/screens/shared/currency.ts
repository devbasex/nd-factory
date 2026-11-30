// 通貨の最小単位の桁数（ISO 4217 の minor unit。USD は 2、JPY は 0）
export const minorDigitsOf = (currency: string): number => {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
};
