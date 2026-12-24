export type Slot = {
  free: () => void;
  take: () => Promise<boolean>;
};

export class Slots {
  private readonly size: () => number;
  private used = 0;
  private readonly waiting: Array<() => void> = [];
  private changed: { promise: Promise<void>; resolve: () => void } | undefined;

  constructor(size: () => number) {
    this.size = size;
  }

  open(): boolean {
    return this.used < this.size() && this.waiting.length === 0;
  }

  claim(): Slot {
    this.used += 1;
    let held = true;
    return {
      free: () => {
        if (held) {
          held = false;
          this.release();
        }
      },
      take: async () => {
        if (held) {
          return false;
        }
        await this.acquire();
        held = true;
        return true;
      },
    };
  }

  freed(): Promise<void> {
    if (this.changed === undefined) {
      let resolve = (): void => undefined;
      const promise = new Promise<void>((settle) => {
        resolve = settle;
      });
      this.changed = { promise, resolve };
    }
    return this.changed.promise;
  }

  private acquire(): Promise<void> {
    if (this.open()) {
      this.used += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    this.used -= 1;
    let handedOn = false;
    while (this.waiting.length > 0 && this.used < this.size()) {
      this.used += 1;
      handedOn = true;
      this.waiting.shift()!();
    }
    if (handedOn) {
      return;
    }
    this.changed?.resolve();
    this.changed = undefined;
  }
}
