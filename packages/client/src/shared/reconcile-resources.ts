/** Merge a read with mutations published since that read began, not a second resource store. */
export function reconcileResources<T>(
  incoming: readonly T[], current: readonly T[], baseline: readonly T[],
  key: (item: T) => string, newer: (left: T, right: T) => boolean,
): T[] {
  const currentById = new Map(current.map(item => [key(item), item]));
  const baselineById = new Map(baseline.map(item => [key(item), item]));
  const incomingIds = new Set(incoming.map(key));
  const result = incoming.map(item => {
    const local = currentById.get(key(item));
    return local && newer(local, item) ? local : item;
  });
  for (const item of current) {
    const previous = baselineById.get(key(item));
    if (!incomingIds.has(key(item)) && (!previous || newer(item, previous))) result.push(item);
  }
  return result;
}

export function newerRevision(left: { revision: number }, right: { revision: number }): boolean {
  return left.revision > right.revision;
}
