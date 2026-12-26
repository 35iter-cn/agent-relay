export class InboxDrainer {
  private handler: (() => void) | null = null;

  bind(handler: () => void): void {
    this.handler = handler;
  }

  drainInbox = (): void => {
    this.handler?.();
  };
}
