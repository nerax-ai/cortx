export type PortableEgressDestinationKind =
  'https-origin' | 'network-host' | 'plugin-source' | 'provider' | 'workspace';

export interface PortableEgressDestination {
  kind: PortableEgressDestinationKind;
  value: string;
}

export interface PortableEgressPolicy {
  destinations: PortableEgressDestination[];
  dataClasses: string[];
}
