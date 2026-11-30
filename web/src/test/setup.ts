/**
 * Node 26 exposes `localStorage` as a getter that returns `undefined` unless
 * `--localstorage-file` is passed. That getter shadows happy-dom's storage in
 * Vitest's global environment, so provide a deterministic in-memory Storage
 * for tests that exercise the SDK session or our own draft persistence.
 */
class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.values.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, String(value));
  }
}

for (const name of ["localStorage", "sessionStorage"] as const) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value: new MemoryStorage(),
    writable: true,
  });
}
