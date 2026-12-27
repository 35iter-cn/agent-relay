export class ActorMailbox<T> {
  private chain: Promise<void> = Promise.resolve();
  private pending = 0;

  get depth(): number {
    return this.pending;
  }

  enqueue(item: T, handle: (item: T) => Promise<void>): Promise<void> {
    this.pending += 1;
    const run = this.chain.then(() => handle(item));
    this.chain = run.catch(() => {});
    return run.finally(() => {
      this.pending -= 1;
    });
  }

  idle(): Promise<void> {
    return this.chain;
  }
}
