import type { PortableJsonValue, PortableResourceReference } from './common.js';

export interface PortableStructuredResult<TData extends PortableJsonValue = PortableJsonValue> {
  data: TData;
  resources: PortableResourceReference[];
}

export interface PortableUiOnlyDetails {
  presenter: string;
  details: PortableJsonValue;
}
