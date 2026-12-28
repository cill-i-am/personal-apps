export const inSequence = async <const T, R>(
  cases: Iterable<T>,
  execute: (value: T) => Promise<R>,
) => {
  const results: R[] = [];
  const iterator = cases[Symbol.iterator]();
  const advance: () => Promise<void> = async () => {
    const item = iterator.next();
    if (item.done !== true) {
      results.push(await execute(item.value));
      await advance();
    }
  };
  await advance();
  return results;
};
