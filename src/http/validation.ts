import { z } from "zod";
import { badRequest } from "../lib/errors.ts";

export function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) {
    throw badRequest(
      "Request validation failed",
      r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    );
  }
  return r.data;
}

export function parseId(raw: unknown, what = "id"): number {
  const n = Number(raw);
  if (typeof raw !== "string" || !/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n <= 0) {
    throw badRequest(`Invalid ${what}`);
  }
  return n;
}

export function optionalInt(raw: unknown, what: string): number | undefined {
  if (raw === undefined) return undefined;
  return parseId(raw, what);
}
