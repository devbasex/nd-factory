import type { SealedCode } from "@nd-factory/contracts/rows/local";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import type { ImageProgress, SessionManager } from "./session-containers.ts";

// フロントから始めるログイン（NDF の認証の ndf-auths.ts と、クラウドの自動設定の cloud-setups.ts）が共に使う部品。段の知らせの控え・イメージの用意の待ち・貼り付けたコードの鍵

/** サーバーへまだ送っていない知らせの控え。`idOf` は、どのログインの知らせかを返す */
export function createPendingReports<R extends { readonly kind: string }>(idOf: (report: R) => string, onReport: () => void) {
  let pending: readonly R[] = [];
  return {
    all: (): readonly R[] => pending,
    /** 同じログインの同じ種類の知らせは、新しいものに置き換わる。準備の知らせは、ほかの知らせに置き換わり、後からは足さない */
    add: (next: R): void => {
      const isSame = (r: R): boolean => idOf(r) === idOf(next);
      if (next.kind === "preparing" && pending.some((r) => isSame(r) && r.kind !== "preparing")) return;
      pending = [...pending.filter((r) => !(isSame(r) && (r.kind === next.kind || r.kind === "preparing"))), next];
      onReport();
    },
    drop: (gone: (r: R) => boolean): void => {
      pending = pending.filter((r) => !gone(r));
    },
  };
}

/** `work` を待つ。先に `signal` が来たら、終わりを待たずに `aborted` の失敗を投げる。`work` そのものは止めない */
export async function untilAborted<T>(work: Promise<T>, signal: AbortSignal, aborted: () => Error): Promise<T> {
  let onAbort = (): void => undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(aborted());
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  // 止めた後に失敗しても、拾わずに捨てる
  work.catch(() => undefined);
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

type ImageWait = {
  readonly prepareLogin: SessionManager["prepareLogin"];
  readonly signal: AbortSignal;
  readonly onImage: (progress: ImageProgress) => void;
  readonly aborted: () => Error;
  /** 用意の失敗を、知らせる失敗に直す */
  readonly failed: (error: unknown) => unknown;
};
/** イメージを用意する。用意そのものは、ほかのログインとセッションが同じものを待つので、止めても続ける */
export async function waitForImage({ prepareLogin, signal, onImage, aborted, failed }: ImageWait): Promise<void> {
  const preparing = prepareLogin(onImage).catch((error: unknown) => {
    throw failed(error);
  });
  await untilAborted(preparing, signal, aborted);
}

export type LoginKey = {
  readonly publicKey: string;
  /** フロントが暗号化したコードを開く。期限を過ぎたら expired、開けなければ rejected */
  open(sealed: SealedCode): Promise<{ readonly code: string } | { readonly problem: "expired" | "rejected" }>;
  isExpired(): boolean;
};
/** このログインだけのキーペア。秘密鍵はメモリーにだけ持つ */
export async function createLoginKey(now: () => number, lifetimeMs: number): Promise<LoginKey> {
  const until = now() + lifetimeMs;
  const key = await createOpeningKey();
  const isExpired = (): boolean => now() >= until;
  return {
    publicKey: key.publicKey,
    isExpired,
    open: async (sealed) => {
      if (isExpired()) return { problem: "expired" };
      try {
        return { code: (await key.open(sealed)).trim() };
      } catch {
        return { problem: "rejected" };
      }
    },
  };
}
