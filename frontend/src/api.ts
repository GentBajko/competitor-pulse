import { HealthResponse } from '@competitor-pulse/contract';
import type { z } from 'zod';

export class ApiError extends Error {
  override name = 'ApiError';
}

// Every response is validated against the shared contract: to the browser it's external input.
async function getJson<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S>> {
  const res = await fetch(path, { headers: { accept: 'application/json' } });
  const body: unknown = await res.json().catch(() => undefined);
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiError(`Unexpected response from ${path} (HTTP ${res.status})`);
  return parsed.data;
}

export const getHealth = (): Promise<HealthResponse> => getJson('/api/health', HealthResponse);
