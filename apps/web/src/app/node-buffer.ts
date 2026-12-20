import { Buffer } from "buffer/";

// dockerfile-ast（プロジェクトの Dockerfile の守りの検査。packages/core の session-dockerfile.ts）は、読むときに Node.js の Buffer を使う。
// ブラウザーには無いので、広く使われる互換の部品（buffer）を置く。検査を打つ前に呼ぶ

export function provideNodeBuffer(): void {
  const scope = globalThis as { Buffer?: unknown };
  scope.Buffer ??= Buffer;
}
