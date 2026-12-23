/** Deep snapshots of Agent data, including the URL/file values in Synax messages. */
export function snapshotAgentData<T>(value: T): T {
  const seen = new WeakMap<object, unknown>();
  const copy = (item: unknown): unknown => {
    if (!item || typeof item !== 'object') return item;
    if (seen.has(item)) return seen.get(item);
    if (item instanceof URL) return new URL(item.href);
    if (Array.isArray(item)) {
      const result: unknown[] = [];
      seen.set(item, result);
      for (const entry of item) result.push(copy(entry));
      return result;
    }
    if (Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null) {
      const result: Record<string, unknown> = {};
      seen.set(item, result);
      for (const key of Object.keys(item))
        Object.defineProperty(result, key, {
          value: copy((item as Record<string, unknown>)[key]),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      return result;
    }
    return structuredClone(item);
  };
  return copy(value) as T;
}
