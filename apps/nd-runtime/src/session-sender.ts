// セッションごとに、最後に読んだ値と最後に送り終えた値を持ち、変わったものだけを 1 セッションずつ送る控え（メモリ。起こし直した後に 1 回は送る）。
// 相談の差分（consultation-diffs.ts）と引継ぎ文書の写し（session-handoffs.ts）の送り手が使う

/** 送る要求。`field` の名前で値を載せる */
export type SessionRequest<F extends string, V> = { readonly session_id: string } & { readonly [P in F]: V };

/** `field` は要求に値を載せる名前、`keyOf` は同じ中身かを比べる鍵 */
export function createSessionSender<F extends string, V>(field: F, keyOf: (value: V) => string) {
  const latest = new Map<string, V>();
  const sent = new Map<string, string>();
  const requestOf = (session_id: string, value: V) => ({ session_id, [field]: value }) as SessionRequest<F, V>;
  return {
    /** 読んだ値を覚える。前に読んだものから変わったら真 */
    update: (sessionId: string, value: V): boolean => {
      const before = latest.get(sessionId);
      latest.set(sessionId, value);
      return before === undefined || keyOf(before) !== keyOf(value);
    },
    /** 次に送る要求。送っていない変わりが無ければ null。1 回に 1 セッションずつ送る */
    next: (): SessionRequest<F, V> | null => {
      for (const [sessionId, value] of latest) if (sent.get(sessionId) !== keyOf(value)) return requestOf(sessionId, value);
      return null;
    },
    /** 送り終えた（サーバーが受けたか、閉じたと返した） */
    sent: (request: SessionRequest<F, V>): void => {
      sent.set(request.session_id, keyOf(request[field]));
    },
    /** 無くなったセッションの控えを捨てる */
    keep: (sessionIds: ReadonlySet<string>): void => {
      for (const id of [...latest.keys()]) if (!sessionIds.has(id)) latest.delete(id);
      for (const id of [...sent.keys()]) if (!sessionIds.has(id)) sent.delete(id);
    },
  };
}
