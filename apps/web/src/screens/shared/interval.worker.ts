// 裏のタブでも遅れない時計（poll.ts の usePollHidden）。ページの時計は、裏に 5 分いると 1 分に 1 回まで絞られるが、Worker は絞られない

const scope = globalThis as unknown as { onmessage: ((event: MessageEvent<number>) => void) | null; postMessage(message: null): void };

/** ページから受けた間隔（ミリ秒）ごとに知らせる。止めるときは Worker ごと終える */
scope.onmessage = ({ data }) => void setInterval(() => scope.postMessage(null), data);
