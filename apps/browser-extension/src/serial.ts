/** 続けて呼ばれても、`run` を 1 つずつ順に行う。前の失敗は、次を止めない */
export function serial<A extends unknown[], T>(run: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (...args) => {
    const next = last.then(
      () => run(...args),
      () => run(...args),
    );
    last = next;
    return next;
  };
}
