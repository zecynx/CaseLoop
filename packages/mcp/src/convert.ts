import { z, type ZodRawShape, type ZodTypeAny } from "zod";

/**
 * The JSON Schema subset emitted by the worker's zod conversion. Only the
 * constructs M2 actions use are interpreted; M7 extends coverage.
 */
export interface JsonSchemaObject {
  type?: string;
  properties?: Record<string, JsonSchemaObject>;
  required?: string[];
  items?: JsonSchemaObject | JsonSchemaObject[];
  enum?: unknown[];
  description?: string;
  [key: string]: unknown;
}

const WARN_PREFIX = "[caseloop-mcp]";

function warnUnsupported(where: string, detail: string): void {
  console.warn(`${WARN_PREFIX} ${where}: ${detail}; falling back to z.any()`);
}

function convertEnum(values: unknown[], where: string): ZodTypeAny | null {
  if (values.length === 0) {
    warnUnsupported(where, "empty enum");
    return null;
  }
  if (values.every((value) => typeof value === "string")) {
    return z.enum(values as [string, ...string[]]);
  }
  if (
    values.every(
      (value) =>
        value === null ||
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean",
    )
  ) {
    const literals = values.map((value) => z.literal(value));
    if (literals.length === 1) return literals[0];
    return z.union([literals[0], literals[1], ...literals.slice(2)]);
  }
  warnUnsupported(where, "enum with non-primitive values");
  return null;
}

/** Convert one property schema. Returns null when the shape is unsupported. */
function convertValue(schema: JsonSchemaObject, where: string): ZodTypeAny | null {
  if (Array.isArray(schema.enum)) {
    return convertEnum(schema.enum, where);
  }

  switch (schema.type) {
    case "string":
      return z.string();
    case "number":
      return z.number();
    case "integer":
      return z.number().int();
    case "boolean":
      return z.boolean();
    case "array": {
      if (schema.items === undefined || Array.isArray(schema.items)) {
        warnUnsupported(where, "array without a single item schema");
        return z.array(z.any());
      }
      const item = convertValue(schema.items, `${where}[]`);
      if (item === null) {
        warnUnsupported(where, "array item is unsupported");
        return z.array(z.any());
      }
      return z.array(item);
    }
    default:
      warnUnsupported(
        where,
        schema.type === undefined
          ? "missing type"
          : `unsupported type "${schema.type}"`,
      );
      return null;
  }
}

/**
 * Convert the worker's top-level object JSON Schema into a zod v3 raw shape
 * suitable for `McpServer.registerTool({ inputSchema })`.
 */
export function jsonSchemaToZodShape(schema: JsonSchemaObject): ZodRawShape {
  if (
    schema.type !== "object" ||
    schema.properties === undefined ||
    schema.properties === null
  ) {
    warnUnsupported("root", "expected an object schema with properties");
    return {};
  }

  const required = new Set(schema.required ?? []);
  const shape: ZodRawShape = {};

  for (const [name, property] of Object.entries(schema.properties)) {
    let converted = convertValue(property, name);
    if (converted === null) converted = z.any();
    if (property.description !== undefined) {
      converted = converted.describe(property.description);
    }
    if (!required.has(name)) converted = converted.optional();
    shape[name] = converted;
  }

  return shape;
}
