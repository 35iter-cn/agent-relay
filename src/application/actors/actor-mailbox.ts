export class ActorMailbox<T> {
  private chain: Promise<unknown> = Promise.resolve();
  private pending = 0;

  get depth(): number {
    return this.pending;
  }

  enqueue<R>(item: T, handle: (item: T) => Promise<R>): Promise<R> {
    this.pending += 1;
    const run = this.chain.then(() => handle(item));
    this.chain = run.catch(() => {});
    return run.finally(() => {
      this.pending -= 1;
    });
  }

  idle(): Promise<void> {
    return this.chain.then(() => {});
  }
}
