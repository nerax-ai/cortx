import type { PortableProject, PortableProjectSession } from '@cortx-ai/sdk';
import type { AggregateCommitInput } from '../commit-log/index.js';

export const PRODUCT_DOMAIN_STORE_SCHEMA_VERSION = 4 as const;

export interface ProductCommandReceipt {
  commandId: string;
  useCaseId: string;
  payloadHash: string;
  result: PortableProject | PortableProjectSession;
}

export interface ProductDomainSnapshot {
  schemaVersion: typeof PRODUCT_DOMAIN_STORE_SCHEMA_VERSION;
  generation: number;
  projects: PortableProject[];
  sessions: PortableProjectSession[];
  commands: ProductCommandReceipt[];
  pendingCommits: AggregateCommitInput[];
}

export interface ProductDomainRepository {
  load(): Promise<ProductDomainSnapshot>;
  compareAndSwap(expectedGeneration: number, next: ProductDomainSnapshot): Promise<boolean>;
}

export function emptyProductDomainSnapshot(): ProductDomainSnapshot {
  return {
    schemaVersion: PRODUCT_DOMAIN_STORE_SCHEMA_VERSION,
    generation: 0,
    projects: [],
    sessions: [],
    commands: [],
    pendingCommits: [],
  };
}

export function cloneProductDomainSnapshot(snapshot: ProductDomainSnapshot): ProductDomainSnapshot {
  return structuredClone(snapshot);
}
