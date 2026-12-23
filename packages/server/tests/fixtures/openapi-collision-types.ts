interface Payload {
  requiredValue: string;
}
export interface CollisionSchemas {
  Payload: Payload;
  Nested: { value: Payload };
  Error: { error: { message: string } };
}
