import { LOCAL_ENV_OPENED_NUMBER, localEnvGateKey, localEnvName, localEnvTailnetHost } from "@nd-factory/contracts/rows/local/local-envs";
import type { CommandRunner } from "../command.ts";
import { SHORT_MS } from "../session-containers.ts";
import { envLabel, gateContainer, localEnvNetwork, longRunArgs } from "./containers.ts";

// 受付（docs/nd-factory/local-environment.md の「守り」）。PC のポートを出すただ 1 つのコンテナで、名前・オリジン・合言葉を調べてからアプリへ渡す

/** 受付のイメージ。中の道具（busybox の nc と chown）は、ポートの待ちとボリュームの用意にも使う */
export const GATE_IMAGE = "caddy:2";
/** 受付がコンテナの中で待つポート */
export const GATE_PORT = 8080;
const GATE_MEMORY_MB = 256;
/** 受付の記録のうち、届いた番号の項目 */
export const OPENED_FIELD = "opened_number";

export type Gate = {
  readonly env: string;
  /** PC に出すポート */
  readonly port: number;
  readonly key: string;
  /** 開くサービスの名前とポート。受付が渡す先はここだけ */
  readonly target: { readonly service: string; readonly port: number };
  /** `serve` を張っている間だけ受ける、この PC の `ts.net` の名前。張っていなければ null */
  readonly tailnetHost: string | null;
};

/** 同じ PC から開く URL */
export const localEnvUrl = (env: string, port: number): string => `http://${env}.localhost:${port}`;

/**
 * 受付の設定。指示は `route` の中に、調べる順に並べる。外に置くと Caddy が並べ替え、Cookie を消してから合言葉を調べる。
 * 名前と合言葉はそのまま埋めるので、形に合わなければ投げる。失敗の記録は URL を含むので出さない。
 * 要求の記録は、使っているかを見るための時刻（lifetime.ts が読む）と、開く URL に付いた番号（opened.ts が読む）だけにする。URL・Cookie・応答のヘッダーは落とし、断った要求と、WebSocket とそのつなぎ直しは残さない。
 * オリジンは、届いた `Host` と同じかを見る。`ts.net` の名前では `https` のものだけを受ける。SSH の転送で手元の番号を替えると、ブラウザーは替えた番号を両方に付ける。名前は、その前の `host` の検査が決まったものに限っている
 */
export function gateConfig({ env, key, target, tailnetHost }: Omit<Gate, "port">): string {
  const name = localEnvName.parse(env);
  const secret = localEnvGateKey.parse(key);
  const origins = [{ host: `${name}.localhost`, scheme: "http" }, ...(tailnetHost === null ? [] : [{ host: localEnvTailnetHost.parse(tailnetHost), scheme: "https" }])];
  const sameOrigins = origins.map(({ host, scheme }) => `			not {
				host ${host}
				vars {http.request.header.Origin} ${scheme}://{http.request.hostport}
			}`);
  return `{
	admin off
	auto_https off
	persist_config off
	log default {
		level ERROR
		exclude http.log.error
	}
}
http://:${GATE_PORT} {
	log {
		output stdout
		format filter {
			wrap json
			fields {
				request delete
				resp_headers delete
			}
		}
	}
	route {
		@upgrade header Upgrade *
		log_skip @upgrade
		@other_host not host ${origins.map(({ host }) => host).join(" ")}
		log_skip @other_host
		respond @other_host 421
		@other_origin {
			header Origin *
${sameOrigins.join("\n")}
		}
		log_skip @other_origin
		respond @other_origin 403
		@open path /__nd/open
		route @open {
			@key query key=${secret}
			route @key {
				@number vars_regexp {http.request.uri.query.number} ${LOCAL_ENV_OPENED_NUMBER.source}
				log_append @number ${OPENED_FIELD} {http.request.uri.query.number}
				header Set-Cookie "nd_gate_${name}=${secret}; Path=/; HttpOnly; SameSite=Lax"
				header Cache-Control no-store
				header Referrer-Policy no-referrer
				redir * / 303
			}
			log_skip
			respond 403
		}
		@no_key not vars {http.request.cookie.nd_gate_${name}} ${secret}
		log_skip @no_key
		respond @no_key 403
		request_header Cookie "(^|;)\\s*nd_gate_[^=;]*=[^;]*" ""
		request_header Cookie "^;\\s*" ""
		reverse_proxy ${target.service}:${target.port}
	}
}
`;
}

/** 受付を起こす `docker run` の引数。ポートは PC の中（`127.0.0.1` と、あれば `::1`）だけに出す。片方が空いていると、ほかのプログラムがそこで待って合言葉を受け取れる */
export function gateRunArgs(gate: Gate, hosts: readonly string[]): string[] {
  return [
    ...["run", ...longRunArgs(GATE_MEMORY_MB, 256), "--user", "65534:65534", "--read-only"],
    ...["--name", gateContainer(gate.env), ...envLabel(gate.env), "--network", localEnvNetwork(gate.env)],
    ...hosts.flatMap((host) => ["--publish", `${host.includes(":") ? `[${host}]` : host}:${gate.port}:${GATE_PORT}`]),
    ...["--env", `ND_GATE_CONFIG=${gateConfig(gate)}`, "--entrypoint", "sh", GATE_IMAGE],
    ...["-c", 'exec caddy run --adapter caddyfile --config - <<EOF\n$ND_GATE_CONFIG\nEOF'],
  ];
}

/** 動いている受付の合言葉。nd ランタイムは残さないので、起こし直した後も受付の設定から読む。読めなければ null */
export async function readGateKey(docker: CommandRunner, env: string): Promise<string | null> {
  const found = await docker(["container", "inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", gateContainer(env)], { timeoutMs: SHORT_MS }).catch(() => null);
  return localEnvGateKey.safeParse(/^\s*@key query key=(\S+)$/m.exec(found?.stdout ?? "")?.[1]).data ?? null;
}
