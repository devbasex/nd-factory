import { lookup as systemLookup } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent, type Dispatcher, fetch as undiciFetch } from "undici";

// 利用者が入れた URL への送信（docs/nd-factory/plugins.md の「URL を自分で足すコネクタの守り」）。https の 443 番だけへ送り、名前を解決した先が
// インターネットのアドレスでなければつながない。確かめたアドレスにそのままつなぐので、調べた後に別のアドレスへ変わる形も通らない

/** 送ってはいけない宛先 */
export class RefusedDestinationError extends Error {
  override name = "RefusedDestinationError";
}
export class ResponseTooLargeError extends Error {
  override name = "ResponseTooLargeError";
}

const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 180_000;

// 許すのは、ふつうの公開のアドレス（unicast）だけにする。私的・ループバック・リンクローカル（クラウドのメタデータ）・共有・予約・変換用の範囲は、どれも別の名前になる。
// IPv4 を写した IPv6 は、中の IPv4 で見る
const isPublicAddress = (address: string): boolean => ipaddr.process(address).range() === "unicast";

/** 名前の解決。1 つでも公開でないアドレスが混ざれば断り、確かめたアドレスだけを接続へ渡す */
const publicLookup =
  (lookup: LookupFunction): LookupFunction =>
  (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, found) => {
      if (error !== null) return callback(error, []);
      const addresses = Array.isArray(found) ? found : [];
      const [first] = addresses;
      if (first === undefined || !addresses.every(({ address }) => isPublicAddress(address))) return callback(new RefusedDestinationError("公開のアドレスでない宛先へは送らない"), []);
      return options.all === true ? callback(null, addresses) : callback(null, first.address, first.family);
    });
  };

function checkUrl({ protocol, port, username, password, hostname }: URL): void {
  if (protocol !== "https:" || port !== "" || username !== "" || password !== "") throw new RefusedDestinationError("https の 443 番のほかへは送らない");
  // アドレスを直に書いた URL は、名前の解決を通らない
  const address = hostname.replace(/^\[|\]$/g, "");
  if (isIP(address) !== 0 && !isPublicAddress(address)) throw new RefusedDestinationError("公開のアドレスでない宛先へは送らない");
}

/** 読んだ量が上限を超えたら、流れを失敗にする。圧縮は解いた後の大きさで数える */
function limited(maxBytes: number): TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>> {
  let read = 0;
  return new TransformStream({
    transform(chunk, controller) {
      read += chunk.byteLength;
      if (read > maxBytes) controller.error(new ResponseTooLargeError("応答が大きすぎる"));
      else controller.enqueue(chunk);
    },
  });
}

type PublicFetchOptions = {
  // テストで差し替える。既定は OS の名前の解決と、解決した先を確かめる本物の接続
  readonly lookup?: LookupFunction;
  readonly dispatcher?: Dispatcher;
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
};

/** 応答の本文を流れのまま返す fetch。転送には従わず、3xx をそのまま返す。期限は、本文を読み終えるまでを数える */
export function createPublicFetch({ lookup = systemLookup as LookupFunction, dispatcher = new Agent({ connect: { lookup: publicLookup(lookup) } }), maxBytes = MAX_BYTES, timeoutMs = TIMEOUT_MS }: PublicFetchOptions = {}) {
  return async (url: string | URL, init: RequestInit = {}): Promise<Response> => {
    const target = new URL(url);
    checkUrl(target);
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(init.signal ? [init.signal] : [])]);
    try {
      const { status, statusText, headers, body } = await undiciFetch(target, { method: init.method ?? "GET", headers: [...new Headers(init.headers)], body: (init.body ?? null) as string | null, redirect: "manual", signal, dispatcher });
      return new Response(body === null ? null : (body as ReadableStream<Uint8Array<ArrayBuffer>>).pipeThrough(limited(maxBytes)), { status, statusText, headers: [...headers] });
    } catch (error) {
      // undici は、接続の失敗を TypeError に包む
      throw error instanceof Error && error.cause instanceof RefusedDestinationError ? error.cause : error;
    }
  };
}
