import type { PortableResourceReference } from './common.js';

export type PortableEffectKind =
  | 'workspace.read'
  | 'workspace.write'
  | 'process.spawn'
  | 'process.signal'
  | 'network.read'
  | 'external.write'
  | 'admin.mutate'
  | 'secret.submit'
  | 'secret.use'
  | 'permission.change'
  | 'trust.change'
  | 'plugin.manage'
  | 'irreversible';

export interface PortableEffectFact {
  kind: PortableEffectKind;
  target?: PortableResourceReference;
}
