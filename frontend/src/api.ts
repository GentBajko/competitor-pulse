import {
  Competitor,
  CompetitorList,
  ErrorResponse,
  HealthResponse,
  NEXT_CURSOR_HEADER,
  SnapshotList,
  type Snapshot,
} from '@competitor-pulse/contract';
import type { z } from 'zod';

export class ApiError extends Error {
  override name = 'ApiError';
}

// Every response is validated against the shared contract: to the browser it's external input.
async function request<S extends z.ZodType>(
  path: string,
  schema: S,
  init?: RequestInit,
): Promise<{ data: z.output<S>; headers: Headers }> {
  const res = await fetch(path, {
    ...init,
    headers: { accept: 'application/json', ...init?.headers },
  });
  const body: unknown = res.status === 204 ? undefined : await res.json().catch(() => undefined);
  if (!res.ok) {
    const error = ErrorResponse.safeParse(body);
    throw new ApiError(
      error.success ? (error.data.message ?? error.data.error) : `HTTP ${res.status}`,
    );
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiError(`Unexpected response from ${path}`);
  return { data: parsed.data, headers: res.headers };
}

export const getHealth = async (): Promise<HealthResponse> =>
  (await request('/api/health', HealthResponse)).data;

export const listCompetitors = async (): Promise<Competitor[]> =>
  (await request('/api/competitors', CompetitorList)).data;

export const addCompetitor = async (id: string): Promise<Competitor> =>
  (
    await request('/api/competitors', Competitor, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    })
  ).data;

export async function removeCompetitor(id: string): Promise<void> {
  const res = await fetch(`/api/competitors/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (res.status !== 204) throw new ApiError(`Could not remove ${id} (HTTP ${res.status})`);
}

export async function getSnapshots(
  id: string,
  before?: string,
): Promise<{ snapshots: Snapshot[]; next: string | null }> {
  const query = new URLSearchParams({ limit: '50', ...(before ? { before } : {}) });
  const { data, headers } = await request(
    `/api/competitors/${encodeURIComponent(id)}/snapshots?${query.toString()}`,
    SnapshotList,
  );
  return { snapshots: data, next: headers.get(NEXT_CURSOR_HEADER) };
}
