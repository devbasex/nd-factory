// 会話の文に添えた画像のパスの行（docs/nd-factory/detail/machine-messages.md の「会話の文に画像を添える」）。nd ランタイムが文の後ろに 1 枚 1 行で添え、
// フロントが会話ログから読み分ける。行の形をここだけに置く

const IMAGE_LINE = /^\[画像 (\d+)\] (\/\S*\/images\/inp_[^/\s]+\/\d+\.(?:png|jpg|gif|webp))$/;

/** 文の後ろに添える、画像 1 枚の行。number は 1 から */
export const imageLineOf = (number: number, path: string): string => `[画像 ${number}] ${path}`;

/** 文と、後ろに添えた画像のパス（並びの順）に分ける。画像の行が無ければ paths は空 */
export function splitImageLines(content: string): { text: string; paths: readonly string[] } {
  const lines = content.split("\n");
  const paths: string[] = [];
  for (let last = lines.at(-1); last !== undefined; last = lines.at(-1)) {
    const path = IMAGE_LINE.exec(last)?.[2];
    if (path === undefined) break;
    paths.unshift(path);
    lines.pop();
  }
  return { text: lines.join("\n"), paths };
}
