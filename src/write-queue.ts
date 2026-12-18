/**
 * In-process single-writer serial queue.
 * Guarantees FIFO serialized execution for all SQLite write transactions and
 * keeps the in-memory VectorCache strictly consistent with DB state.
 */
export class WriteQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  enqueue<T>(task: () => Promise<T> | T): Promise<T> {
    this.pending++;
    const run = this.tail.then(() => task());
    this.tail = run.then(
      () => {
        this.pending--;
      },
      () => {
        this.pending--;
      },
    );
    return run;
  }

  get size(): number {
    return this.pending;
  }
}
