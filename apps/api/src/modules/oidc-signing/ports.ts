// OIDC の ID token の署名の部品が外の資源（KMS の署名）を呼ぶための型。中身は入口が渡し、テストでは差し替える。
// GitHub のサインインの仲介と、利用者のクラウドへ渡す 1 時間の証明（docs/nd-factory/detail/secrets.md の「1 時間の証明（OIDC）」）の両方が使う。
// 鍵・発行者・関数は使う側ごとに分け、この部品は共有しない

export type SigningKeySlot = { readonly slot: string; readonly keyArn: string };

export type SignerPort = {
  sign(slot: string, message: Uint8Array): Promise<Uint8Array>;
  // DER の SubjectPublicKeyInfo
  publicKey(slot: string): Promise<Uint8Array>;
};
