import { z } from "zod";
import { wireKinds } from "./agent.ts";

const AGENT_SCHEMA_ID = "https://glade.dev/schema/agent.json";

type JsonSchema = Record<string, unknown>;

function messageSchema(schema: z.ZodType): JsonSchema {
  const options = { target: "draft-2020-12", io: "input" } as const;
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, options);
  return rest;
}

function titleOf(schema: z.ZodType): string {
  const title = schema.meta()?.title;
  if (!title) {
    throw new Error("every wire message needs a title in .meta()");
  }
  return title;
}

function agentJsonSchema(): JsonSchema {
  const $defs: Record<string, JsonSchema> = {};

  for (const [kind, schema] of Object.entries(wireKinds)) {
    if (!(schema instanceof z.ZodDiscriminatedUnion)) {
      $defs[kind] = messageSchema(schema);
      continue;
    }

    const refs: JsonSchema[] = [];
    for (const option of schema.options as z.ZodType[]) {
      const name = titleOf(option);
      $defs[name] = messageSchema(option);
      refs.push({ $ref: `#/$defs/${name}` });
    }
    $defs[kind] = { oneOf: refs };
  }

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: AGENT_SCHEMA_ID,
    $defs,
  };
}

export function agentJsonSchemaText(): string {
  const doc = agentJsonSchema();
  return JSON.stringify(doc, null, 2) + "\n";
}
