// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 外部を呼ばず、Chromium の通信を受けて絞る、手元だけのサーバーを立てる
import { createServer } from "node:http";
import { type AddressInfo, connect as connectTo, type Socket } from "node:net";

// ブラウザーの関数の Chromium が外へ出る、ただ 1 つの口（docs/nd-factory/connectors.md の「ログインの型」）。宣言のオリジンのほかへは、つながずに断る。
// ページの側で要求を止める口（Playwright の route）は、転送の先の要求に当たらないので、ブラウザーの外で絞る

export type Connect = (port: number, host: string) => Socket;
export type OriginProxy = { readonly url: string; readonly close: () => Promise<void> };

const REFUSED = "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n";

export async function openOriginProxy(origin: string, connect: Connect = connectTo): Promise<OriginProxy> {
  const { hostname, port: declared } = new URL(origin);
  const port = Number(declared || 443);
  const sockets = new Set<Socket>();
  const track = (socket: Socket): Socket => {
    sockets.add(socket);
    // 切れたことは close で分かる。error を聞かないと、プロセスが落ちる
    return socket.on("error", () => socket.destroy()).on("close", () => sockets.delete(socket));
  };
  // CONNECT でない要求は暗号化しない http で、宣言のオリジン（https）に当たらない
  const server = createServer((_, response) => response.writeHead(403).end());
  server.on("connection", track);
  server.on("connect", (request, client: Socket, head) => {
    if (request.url !== `${hostname}:${port}`) {
      client.end(REFUSED);
      return;
    }
    const service = track(connect(port, hostname));
    service.on("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      service.write(head);
      service.pipe(client).pipe(service);
    });
    service.on("close", () => client.destroy());
    client.on("close", () => service.destroy());
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
