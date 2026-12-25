/** 枠の CSP の script-src に書く nonce。枠を開くたびに作る */
// eslint-disable-next-line no-restricted-properties -- CSP の nonce は ID でないため、横断の部品を通さない
export const newNonce = (): string => crypto.getRandomValues(new Uint32Array(4)).join("");
