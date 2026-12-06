// The HTTP API contract. The backend serialises every response through these schemas and the
// frontend parses every response with them, so the two can't drift apart silently.
import { z } from 'zod';

export const ErrorResponse = z.object({
  error: z.string(),
  message: z.string().optional(),
});
export type ErrorResponse = z.infer<typeof ErrorResponse>;

export const HealthResponse = z.object({
  status: z.enum(['ok', 'degraded']),
  database: z.enum(['ok', 'unreachable']),
});
export type HealthResponse = z.infer<typeof HealthResponse>;
