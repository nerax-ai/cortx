export const PORTABLE_ENVELOPE_PROTOCOL_VERSION = 1 as const;

export type PortableJsonPrimitive = boolean | number | string | null;
export type PortableJsonValue = PortableJsonPrimitive | PortableJsonValue[] | { [key: string]: PortableJsonValue };

export interface PortableActorReference {
  principalId: string;
  delegationChain: string[];
}

export interface PortableResourceReference {
  type: string;
  id: string;
  revision?: string;
  attributes?: Record<string, PortableJsonValue>;
}

export type PortableExpectedVersion =
  { kind: 'resource-revision'; value: string } | { kind: 'runtime-incarnation'; value: string };
