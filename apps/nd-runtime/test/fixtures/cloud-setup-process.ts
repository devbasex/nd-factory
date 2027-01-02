import { createInterface } from "node:readline";
import type { CloudSetupOrder, CloudSetupReport } from "@nd-factory/contracts/machine-endpoint";
import { createCloudSetupManager } from "../../src/cloud-setups.ts";
import { LOGIN_CODE, LOGIN_SECRET, setupDocker } from "./setup-docker.ts";

// クラウドの自動設定の nd ランタイムの側だけを動かすプロセス。apps/* どうしは import しないので、API の通しのテスト
// （apps/api/test/cloud-setup.integration.test.ts）が node で起こし、1 行 1 件の JSON で話す。
// 受け取る行: 指示（orders）と、知らせを 1 件サーバーが受け取った印（sent）。標準入力が閉じたら、残りを知らせて終える

type Line = { readonly now: number; readonly orders?: readonly CloudSetupOrder[]; readonly sent?: true };

const docker = setupDocker();
const problems: string[] = [];
const say = (line: object): void => void process.stdout.write(`${JSON.stringify(line)}\n`);
let now = Date.now();
/** サーバーへ送っている途中の知らせ。nd ランタイムと同じく、1 件ずつ送る */
let telling: CloudSetupReport | undefined;

const setups = createCloudSetupManager({
  docker: docker.runner,
  stream: docker.stream,
  // 引数の中身とイメージの選び方は、../cloud-setups.integration.test.ts が本物の作り手で見る
  containers: { prepareLogin: async () => undefined, cloudSetupArgs: async (name) => ["run", "--name", name, "--label", "dev.nd-factory.role=cloud-setup"], cloudSetups: async () => [...docker.boxes.keys()] },
  isOn: () => true,
  now: () => now,
  onReport: () => tell(),
  onProblem: (reason) => problems.push(reason),
});
function tell(): void {
  if (telling !== undefined) return;
  [telling] = setups.reports();
  if (telling !== undefined) say({ report: telling });
}

say({ login: { code: LOGIN_CODE, secret: LOGIN_SECRET } });
for await (const text of createInterface({ input: process.stdin })) {
  const line = JSON.parse(text) as Line;
  now = line.now;
  if (line.orders !== undefined) setups.accept(line.orders);
  if (line.sent === true && telling !== undefined) {
    setups.sent(telling, false);
    telling = undefined;
    tell();
  }
}
say({ end: { boxes: docker.boxes.size, calls: [docker.calls, docker.base.calls], problems } });
setups.close();
await setups.idle();
docker.remove();
