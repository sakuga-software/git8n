/** Gives a function that runs tasks, at most `limit` at once, in the order of the calls. */
export const createLimit = (limit: number): (<T>(task: () => Promise<T>) => Promise<T>) => {
  const waiting: Array<() => void> = [];
  let running = 0;

  return async (task) => {
    if (running < limit) running += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));

    try {
      return await task();
    } finally {
      const next = waiting.shift();

      // The place goes straight to the next task, so `running` does not change.
      if (next) next();
      else running -= 1;
    }
  };
};
