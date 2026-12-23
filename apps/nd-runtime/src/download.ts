/** 取得の上限。redirect を省くと転送を追う */
export type DownloadLimits = { readonly timeoutMs: number; readonly maxBytes: number; readonly redirect?: "error" };

/** 配布物を取得する。成功と答えないか、上限の長さか大きさを超えたら投げる。中身は確かめないので、呼ぶ側が SHA-256 で確かめる */
export async function download(url: string, doFetch: typeof fetch, { timeoutMs, maxBytes, ...init }: DownloadLimits): Promise<Buffer> {
  const response = await doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok || response.body === null) throw new Error(`状態 ${response.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error("配布物が大きすぎる");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
