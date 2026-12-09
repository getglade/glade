import assert from "node:assert/strict";
import { z } from "zod";

type Json = Record<string, any>;

function resolveRefs(node: unknown, document: Json): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => resolveRefs(item, document));
  }
  if (!node || typeof node !== "object") {
    return node;
  }

  const object = node as Json;
  if (typeof object.$ref === "string") {
    const name = object.$ref.replace("#/components/schemas/", "");
    return resolveRefs(document.components.schemas[name], document);
  }
  const resolved: Json = {};
  for (const [key, value] of Object.entries(object)) {
    resolved[key] = resolveRefs(value, document);
  }
  return resolved;
}

function matches(template: string, path: string): boolean {
  const pattern = template.replace(/\{[^}]+\}/g, "[^/]+");
  return new RegExp(`^${pattern}$`).test(path);
}

/**
 * Checks an answer against the OpenAPI document the server serves: a documented route may only
 * answer with a status it declares, and a JSON body must match that status's schema. Paths the
 * document doesn't list (extension routes, unknown routes) aren't checked.
 */
export function responseChecker(document: Json) {
  const schemas = new Map<string, z.ZodType>();

  return (method: string, path: string, status: number, body: unknown): void => {
    const prefix = new URL(document.servers[0].url).pathname.replace(/\/$/, "");
    const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    const template = Object.keys(document.paths).find((candidate) => matches(candidate, relative));
    const operation = template && document.paths[template][method.toLowerCase()];
    const passedThrough = template?.startsWith("/v1/x/");
    if (!operation || passedThrough) {
      return;
    }

    const what = `${method} ${template} answered ${status}`;
    const declared = operation.responses[String(status)];
    assert.ok(declared, `${what}, which the OpenAPI document doesn't declare`);
    const jsonSchema = declared.content?.["application/json"]?.schema;
    if (!jsonSchema) {
      return;
    }

    const key = `${method} ${template} ${status}`;
    if (!schemas.has(key)) {
      schemas.set(key, z.fromJSONSchema(resolveRefs(jsonSchema, document) as never));
    }
    const result = schemas.get(key)!.safeParse(body);
    assert.ok(result.success, `${what} with a body that isn't its schema: ${result.error?.message}`);
  };
}
