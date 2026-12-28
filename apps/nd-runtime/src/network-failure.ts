// サービスにつながらなかった失敗の別。常駐の要求（client.ts）と、つながらない PC の診断（service-probe.ts）が同じ見分け方を使う

/** dns は名前を引けない、connect はつながらないか途中で切れた、timeout は時間の上限を過ぎた、tls は証明書か TLS のやり取りの誤り */
export const NETWORK_FAILURES = ["dns", "connect", "timeout", "tls"] as const;
export type NetworkFailure = (typeof NETWORK_FAILURES)[number];

/** 上限の合図（`AbortSignal.timeout`）が投げる誤りの名前と、OS と `fetch` の時間切れのコード */
const TIMEOUT = /^(TimeoutError|AbortError|ETIMEDOUT|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT)$/;
const DNS = /^(ENOTFOUND|ENODATA|EAI_[A-Z]+)$/;
/** Node.js と OpenSSL の、証明書の検証と TLS のやり取りの誤りのコード */
const TLS = /^(EPROTO|ERR_(TLS|SSL|OSSL)_.+|UNABLE_TO_.+|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_.+|CRL_.+|ERROR_IN_C(ERT|RL)_.+|INVALID_(CA|PURPOSE)|PATH_LENGTH_EXCEEDED|HOSTNAME_MISMATCH)$/;

/** `fetch` は誤りを包んで投げるので、原因をたどって見分ける。どれにも当たらなければ connect */
export function networkFailureOf(error: unknown): NetworkFailure {
  for (let current = error; current instanceof Error; current = current.cause) {
    const names = [current.name, "code" in current && typeof current.code === "string" ? current.code : ""];
    if (names.some((name) => TIMEOUT.test(name))) return "timeout";
    if (names.some((name) => DNS.test(name))) return "dns";
    if (names.some((name) => TLS.test(name))) return "tls";
  }
  return "connect";
}
