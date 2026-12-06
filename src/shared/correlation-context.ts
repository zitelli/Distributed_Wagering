import { AsyncLocalStorage } from "async_hooks";

const als = new AsyncLocalStorage<string>();

export class CorrelationContext {
  static run<T>(id: string, fn: () => T): T {
    return als.run(id, fn);
  }
  static runAsync<T>(id: string, fn: () => Promise<T>): Promise<T> {
    return als.run(id, fn);
  }
  static get(): string | undefined {
    return als.getStore();
  }
}
