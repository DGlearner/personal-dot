import type { FastifyRequest } from "fastify";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

export const string = (maxLength = 500) =>
  Type.String({ minLength: 1, maxLength, pattern: "^[^\\u0000]*\\S[^\\u0000]*$" });
export const object = <T extends Record<string, TSchema>>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
export const none = object({});
export function input<T extends TSchema>(
  request: FastifyRequest,
  schema: T,
): Static<T> {
  if (!Value.Check(schema, request.body)) throw new Error("INVALID_INPUT");
  return request.body as Static<T>;
}

export const param = (request: FastifyRequest, name = "id") =>
  (request.params as Record<string, string>)[name]!;
