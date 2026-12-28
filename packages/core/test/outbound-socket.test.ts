import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Readable } from "node:stream";
import { DescribeTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { awsClientConfigOf, DeadlineHttpHandler, type AwsClientConfig } from "../src/outbound.ts";

// AWS SDK の要求の期限を、127.0.0.1 の実のソケットと実のタイマーで確かめる。AWS には繋がない

let server: Server | undefined;
let received = 0;

async function listen(onRequest: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> {
  received = 0;
  server = createServer((req, res) => {
    received += 1;
    onRequest(req, res);
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => server?.close(resolve));
  server = undefined;
});

function dynamoAt(port: number, config: AwsClientConfig, maxAttempts: number): DynamoDBClient {
  return new DynamoDBClient({
    region: "us-west-2",
    ...config,
    maxAttempts,
    endpoint: `http://127.0.0.1:${port}`,
    credentials: { accessKeyId: "AKIDTEST", secretAccessKey: "test" },
  });
}

async function timed(client: DynamoDBClient): Promise<{ error: unknown; elapsed: number }> {
  const started = Date.now();
  const error = await client.send(new DescribeTableCommand({ TableName: "t" })).catch((e: unknown) => e);
  client.destroy();
  return { error, elapsed: Date.now() - started };
}

// 頭書きと本文の最初の一片だけを返し、本文を閉じない
function stallBody(_req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, { "content-type": "application/x-amz-json-1.0", "content-length": "1000" });
  res.write('{"Table":');
}

describe("awsClient の要求の期限", () => {
  it("応答しない相手は、期限で警告だけで待ち続けず TimeoutError で切る", async () => {
    const port = await listen(() => undefined);
    // 方針の期限（2 秒）を渡すことは outbound.test.ts が確かめるので、ここでは短い期限で切れることだけを見る
    const { error, elapsed } = await timed(dynamoAt(port, { ...awsClientConfigOf("dynamodb"), requestHandler: new DeadlineHttpHandler(150) }, 1));
    expect(error).toMatchObject({ name: "TimeoutError" });
    expect(elapsed).toBeLessThan(150 + 1_000);
  }, 10_000);

  it("頭書きの後に本文が止まる相手も、期限で TimeoutError で切る", async () => {
    const port = await listen(stallBody);
    const { error, elapsed } = await timed(dynamoAt(port, { ...awsClientConfigOf("dynamodb"), requestHandler: new DeadlineHttpHandler(150) }, 1));
    expect(error).toMatchObject({ name: "TimeoutError" });
    expect(elapsed).toBeGreaterThanOrEqual(140);
    expect(elapsed).toBeLessThan(150 + 1_000);
  }, 10_000);

  it("本文が止まって切った要求は、SDK が一時の失敗として繰り返す", async () => {
    const port = await listen(stallBody);
    const { error } = await timed(dynamoAt(port, { ...awsClientConfigOf("dynamodb"), requestHandler: new DeadlineHttpHandler(150) }, 2));
    expect(error).toMatchObject({ name: "TimeoutError" });
    expect(received).toBe(2);
  }, 10_000);

  it("期限の内に本文を読み終えた要求は成功し、後で期限が来ても何も起きない", async () => {
    const port = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/x-amz-json-1.0" });
      res.end(JSON.stringify({ Table: { TableName: "t" } }));
    });
    const client = dynamoAt(port, { ...awsClientConfigOf("dynamodb"), requestHandler: new DeadlineHttpHandler(150) }, 1);
    const result = await client.send(new DescribeTableCommand({ TableName: "t" }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    client.destroy();
    expect(result.Table?.TableName).toBe("t");
  }, 10_000);
});

type HandleArgs = Parameters<DeadlineHttpHandler["handle"]>;

function requestTo(port: number): HandleArgs[0] {
  return { protocol: "http:", hostname: "127.0.0.1", port, method: "GET", path: "/", query: {}, headers: {} } as unknown as HandleArgs[0];
}

function answerOk(_req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("ok");
}

async function readAll(body: Readable): Promise<string> {
  let text = "";
  for await (const chunk of body) text += String(chunk);
  return text;
}

// AWS SDK が型で受け付ける従来の Smithy のシグナル（aborted と onabort だけを持つ）
function legacySignal(): { aborted: boolean; onabort: ((this: unknown, ev: unknown) => unknown) | null; abort: () => void } {
  const signal = {
    aborted: false,
    onabort: null as ((this: unknown, ev: unknown) => unknown) | null,
    abort() {
      signal.aborted = true;
      signal.onabort?.call(signal, {});
    },
  };
  return signal;
}

describe("DeadlineHttpHandler の呼び手のシグナル", () => {
  it("従来の Smithy のシグナルを渡しても TypeError を投げずに送り、済んだら onabort を元へ戻す", async () => {
    const port = await listen(answerOk);
    const handler = new DeadlineHttpHandler(1_000);
    const signal = legacySignal();
    const { response } = await handler.handle(requestTo(port), { abortSignal: signal });
    expect(await readAll(response.body as Readable)).toBe("ok");
    expect(signal.onabort).toBeNull();
    handler.destroy();
  }, 10_000);

  it("従来のシグナルを切ると、期限を待たず TimeoutError でない誤りで止まる", async () => {
    const port = await listen(() => undefined);
    const handler = new DeadlineHttpHandler(5_000);
    const signal = legacySignal();
    const started = Date.now();
    const pending = handler.handle(requestTo(port), { abortSignal: signal });
    setTimeout(() => signal.abort(), 50);
    const error = await pending.catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "AbortError" });
    expect(Date.now() - started).toBeLessThan(1_000);
    handler.destroy();
  }, 10_000);

  it("ネイティブのシグナルを切っても止まり、前から切れたシグナルは送らずに止まる", async () => {
    const port = await listen(() => undefined);
    const handler = new DeadlineHttpHandler(5_000);
    const controller = new AbortController();
    const pending = handler.handle(requestTo(port), { abortSignal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    expect(await pending.catch((e: unknown) => e)).toMatchObject({ name: "AbortError" });
    const before = received;
    expect(await handler.handle(requestTo(port), { abortSignal: AbortSignal.abort() }).catch((e: unknown) => e)).toMatchObject({ name: "AbortError" });
    expect(received).toBe(before);
    handler.destroy();
  }, 10_000);
});

describe("DeadlineHttpHandler の流れの本文", () => {
  // 期限は本文の読み終わりまで掛かる。流れの本文を返す呼び出し（S3 の GetObject など）を包むと、期限で本文が切れる。
  // この挙動を固め、流れの本文を返すクライアントへ awsClient を使う変更がここで気づかれるようにする
  it("期限を過ぎて流れ続ける本文は、期限で TimeoutError として切る（読み終えずに返す呼び出しには使えない）", async () => {
    let tick: ReturnType<typeof setInterval> | undefined;
    const port = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      tick = setInterval(() => res.write("x"), 20);
      res.once("close", () => clearInterval(tick));
    });
    const handler = new DeadlineHttpHandler(200);
    const started = Date.now();
    const { response } = await handler.handle(requestTo(port));
    const error = await readAll(response.body as Readable).catch((e: unknown) => e);
    clearInterval(tick);
    expect(error).toMatchObject({ name: "TimeoutError" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(Date.now() - started).toBeLessThan(200 + 1_000);
    handler.destroy();
  }, 10_000);
});

describe("DeadlineHttpHandler の期限のタイマー", () => {
  it("本文を読まずに捨てても、期限のタイマーがプロセスの終わりを引き止めない（unref）", async () => {
    const port = await listen(answerOk);
    const timers: ReturnType<typeof setTimeout>[] = [];
    const original = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      const timer = original(...args);
      timers.push(timer);
      return timer;
    }) as typeof setTimeout);
    const handler = new DeadlineHttpHandler(60_000);
    try {
      await handler.handle(requestTo(port));
    } finally {
      spy.mockRestore();
    }
    const deadline = timers.find((t) => (t as unknown as { _idleTimeout?: number })._idleTimeout === 60_000);
    expect(deadline).toBeDefined();
    expect(deadline?.hasRef()).toBe(false);
    clearTimeout(deadline);
    handler.destroy();
  }, 10_000);
});
