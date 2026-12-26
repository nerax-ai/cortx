import type { PortableEgressDestination, PortableEgressPolicy } from '@cortx-ai/sdk';

export function normalizeEgressPolicy(policy: PortableEgressPolicy): PortableEgressPolicy {
  return {
    destinations: unique(policy.destinations.map(normalizeDestination), destinationKey),
    dataClasses: [...new Set(policy.dataClasses.map((value) => value.trim()).filter(Boolean))].sort(),
  };
}

export function egressPolicyIsSubset(requested: PortableEgressPolicy, reviewed: PortableEgressPolicy): boolean {
  const normalizedRequested = normalizeEgressPolicy(requested);
  const normalizedReviewed = normalizeEgressPolicy(reviewed);
  const destinations = new Set(normalizedReviewed.destinations.map(destinationKey));
  const dataClasses = new Set(normalizedReviewed.dataClasses);
  return (
    normalizedRequested.destinations.every((destination) => destinations.has(destinationKey(destination))) &&
    normalizedRequested.dataClasses.every((dataClass) => dataClasses.has(dataClass))
  );
}

export function normalizeDestination(destination: PortableEgressDestination): PortableEgressDestination {
  const value = destination.value.trim();
  if (!value) throw new Error('egress destination must be non-empty');
  if (destination.kind === 'https-origin') {
    const url = new URL(value);
    if (url.protocol !== 'https:') throw new Error('https-origin destinations must use HTTPS');
    return { kind: destination.kind, value: url.origin };
  }
  if (destination.kind === 'network-host') return { kind: destination.kind, value: value.toLowerCase() };
  return { kind: destination.kind, value };
}

export function destinationKey(destination: PortableEgressDestination): string {
  const normalized = normalizeDestination(destination);
  return `${normalized.kind}:${normalized.value}`;
}

function unique<T>(values: T[], key: (value: T) => string): T[] {
  const entries = new Map(values.map((value) => [key(value), value]));
  return [...entries.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, value]) => value);
}
