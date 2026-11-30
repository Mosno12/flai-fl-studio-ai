export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

// Typed bridge to Promise.withResolvers (lib ES2023 in this repo).
export function deferred<T>(): Deferred<T> {
  return (Promise as unknown as { withResolvers: <U>() => Deferred<U> }).withResolvers<T>();
}

// Strict FIFO queue with a single in-flight task. A deadline on one task
// rejects that caller but never reorders or drops the tasks queued behind it.
export class SerialQueue {
  #tail: Promise<unknown> = Promise.resolve();
  #depth = 0;

  get depth(): number {
    return this.#depth;
  }

  run<T>(task: () => Promise<T>, timeoutMs?: number): Promise<T> {
    this.#depth += 1;
    const result = this.#tail.then(task);

    let guarded: Promise<T> = result;
    if (timeoutMs !== undefined) {
      const { promise, resolve, reject } = deferred<T>();
      const timer = setTimeout(() => {
        reject(new Error(`queue task timeout ${timeoutMs}ms`));
      }, timeoutMs);
      result.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
      guarded = promise;
    }

    // A deadline frees the slot: the next task may start even if the timed-out
    // task is still running underneath.
    this.#tail = guarded.then(
      () => undefined,
      () => undefined,
    );

    return guarded.finally(() => {
      this.#depth -= 1;
    });
  }
}
