// JSON がそのまま残す文字のうち、行を分けて見せるものと、文字の並ぶ向きを変えて別の文に見せるもの
const UNSAFE = /[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const escape = (char: string) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;

/** AI に渡す資料の 1 行。中の文が行の外へ出ないようにする */
export const jsonLine = (value: unknown): string => JSON.stringify(value).replace(UNSAFE, escape);
