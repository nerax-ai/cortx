import {
  cloneProductDomainSnapshot,
  emptyProductDomainSnapshot,
  type ProductDomainRepository,
  type ProductDomainSnapshot,
} from './types.js';

export class MemoryProductDomainRepository implements ProductDomainRepository {
  #snapshot = emptyProductDomainSnapshot();

  async load(): Promise<ProductDomainSnapshot> {
    return cloneProductDomainSnapshot(this.#snapshot);
  }

  async compareAndSwap(expectedGeneration: number, next: ProductDomainSnapshot): Promise<boolean> {
    if (this.#snapshot.generation !== expectedGeneration) return false;
    this.#snapshot = cloneProductDomainSnapshot(next);
    return true;
  }
}
