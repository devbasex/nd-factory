import { SIGNIN_LOCK } from "./quarantine.ts";

// サインアウトの途中のフラグと、ログインの連携の解除の途中のフラグの読み書き（signin.md の「サインアウト」）。
// 秘密を含まないので、暗号化せずに localStorage に置く。サインアウトの 5. が IndexedDB を消した後も残り、
// ほかのタブは storage の事象で見られる。2 つは別の鍵で、両方あればサインアウトのフラグが先に立つ

/** @internal */
export const SIGNOUT_FLAG_KEY = "nd.signout";
/** @internal */
export const UNLINK_FLAG_KEY = "nd.unlink";
const KEYS = [SIGNOUT_FLAG_KEY, UNLINK_FLAG_KEY];

/** 途中のフラグ。token・利用者のデータ・鍵を持たない @internal */
export type SignoutFlag =
  | {
      kind: "signout";
      id: string;
      // 対象のセッションの、sub と origin_jti をつないだ SHA-256
      fingerprint: string;
      // 次に打つ段。proof は「証の準備」
      step: "proof" | 1 | 2 | 3 | 4 | 5 | 6 | 7;
      started_at: string;
      // 6. と 7. の遷移の使い捨ての値
      nonce: string | null;
      logout_attempts: number;
      api_revoke: "confirmed" | "unconfirmed" | null;
      cognito_revoke: "revoked" | "already_ended" | "unconfirmed" | null;
      // 連携の解除から始めたときだけ持つ
      unlink_result: "unlinked" | "not_unlinked" | "unknown" | null;
      unlink_reason: string | null;
    }
  | {
      kind: "unlink";
      id: string;
      fingerprint: string;
      // sent は logins.delete を送った段、check_session は送らずに users.get で存続を確かめる段
      stage: "sent" | "check_session";
      unlink_reason: string | null;
    };

const keyOf = (flag: SignoutFlag) => (flag.kind === "signout" ? SIGNOUT_FLAG_KEY : UNLINK_FLAG_KEY);

/** どちらかのフラグがあるか。同期に答える。読めない値でも、あるものとして扱う */
export function flagPresent(): boolean {
  return KEYS.some((key) => localStorage.getItem(key) !== null);
}

/** 途中のフラグを読む。読めない値は、フラグの無いものとして進まないように投げる。呼ぶのはサインアウトと解除の手順 @internal */
export async function readFlag(): Promise<SignoutFlag | null> {
  const raw = localStorage.getItem(SIGNOUT_FLAG_KEY) ?? localStorage.getItem(UNLINK_FLAG_KEY);
  if (raw === null) return null;
  const flag = JSON.parse(raw) as Partial<SignoutFlag> | null;
  if (flag === null || (flag.kind !== "signout" && flag.kind !== "unlink") || typeof flag.fingerprint !== "string") {
    throw new Error("途中のフラグの形でない");
  }
  return flag as SignoutFlag;
}

/**
 * 段・理由・結果を 1 回の書き込みで更新する。サインインの錠を持って呼ぶ。
 * 解除のフラグをサインアウトのフラグへ置き換えるときは、新しいフラグを書いてから古いフラグを消す。呼ぶのはサインアウトと解除の手順
 * @internal
 */
export async function updateFlag(update: (flag: SignoutFlag) => SignoutFlag): Promise<SignoutFlag> {
  const { held = [] } = await navigator.locks.query();
  if (!held.some((lock) => lock.name === SIGNIN_LOCK)) throw new Error("サインインの錠を持たずにフラグを更新しようとした");
  const current = await readFlag();
  if (current === null) throw new Error("更新するフラグが無い");
  const next = update(current);
  localStorage.setItem(keyOf(next), JSON.stringify(next));
  if (keyOf(next) !== keyOf(current)) localStorage.removeItem(keyOf(current));
  return next;
}

/** ほかのタブがフラグを置いたか書き換えたときに呼ぶ。返す関数で止める */
export function watchFlag(onFlag: () => void, target: EventTarget = window): () => void {
  const listener = (event: Event) => {
    const { key, newValue } = event as StorageEvent;
    if (key !== null && KEYS.includes(key) && newValue !== null) onFlag();
  };
  target.addEventListener("storage", listener);
  return () => target.removeEventListener("storage", listener);
}
