// Ports: what the core needs from its host. A remote host implements them with DynamoDB/S3/GitHub App; the local ledger with
// SQLite/files/gh. The core never imports a host SDK.

export interface StateStore {
  get<T = unknown>(key: string): Promise<T | null>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  /** Read-modify-write; implementations must make it atomic or retry on conflict. */
  update<T = unknown>(key: string, fn: (prev: T | null) => T): Promise<T>;
}

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };
