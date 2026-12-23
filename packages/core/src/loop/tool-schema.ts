import Ajv from 'ajv';

// No remote resolution, defaults, coercion, or field removal. Validation is not a transform.
const validator = new Ajv({ strictSchema: true, strictTypes: false, allowUnionTypes: true, validateFormats: true, addUsedSchema: false });

export function validateToolInput(schema: Record<string, unknown>, input: Record<string, unknown>): string | undefined {
  try {
    if (JSON.stringify(schema).length > 262_144 || JSON.stringify(input).length > 1_048_576) return 'Tool schema/input exceeds validation size limit';
    const validate = validator.compile(schema);
    return validate(input) ? undefined : `Invalid tool input: ${validator.errorsText(validate.errors)}`;
  } catch (error) {
    return `Invalid tool schema: ${error instanceof Error ? error.message : String(error)}`;
  }
}
