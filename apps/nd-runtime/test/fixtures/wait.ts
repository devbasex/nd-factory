/** 条件が成り立つまで、本物の時間で待つ（偽のサーバーや `fs.watch` の通知など、時計では進められないものを待つ） */
export async function waitUntil(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("待ちが切れた");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
