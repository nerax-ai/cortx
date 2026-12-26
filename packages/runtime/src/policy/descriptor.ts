import type { PortableActionDescriptor } from '@cortx-ai/sdk';

export function defineActionDescriptor<const TDescriptor extends PortableActionDescriptor>(
  descriptor: TDescriptor,
): TDescriptor {
  if (!descriptor.useCaseId.trim()) throw new Error('useCaseId must be non-empty');
  if (new Set(descriptor.applicableScopes.map((scope) => scope.kind)).size !== descriptor.applicableScopes.length) {
    throw new Error(`${descriptor.useCaseId} declares a duplicate applicable scope`);
  }
  return descriptor;
}
