import {
  Competitor,
  CompetitorId,
  CompetitorList,
  CreateCompetitorBody,
  ErrorResponse,
  NEXT_CURSOR_HEADER,
  SnapshotList,
  SnapshotQuery,
} from '@competitor-pulse/contract';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Db } from '../db/client.ts';
import { addCompetitor, removeCompetitor } from '../db/competitors.ts';
import {
  competitorExists,
  decodeCursor,
  encodeCursor,
  listCompetitors,
  listSnapshots,
} from './views.ts';

export type ApiDeps = { db: Db; dailyCap: number };

const IdParams = z.object({ id: CompetitorId });

export const apiRoutes: FastifyPluginAsyncZod<ApiDeps> = (app, { db, dailyCap }) => {
  app.get('/api/competitors', { schema: { response: { 200: CompetitorList } } }, async () =>
    listCompetitors(db),
  );

  // Any id is accepted, including ones the source doesn't know (yet): competitors can disappear
  // and come back, so an unknown id is polled like any other and shown as "not found at source".
  app.post(
    '/api/competitors',
    {
      schema: {
        body: CreateCompetitorBody,
        response: { 201: Competitor, 409: ErrorResponse },
      },
    },
    async (request, reply) => {
      const { id } = request.body;
      const result = await addCompetitor(db, id);
      if (result === 'exists') {
        return reply
          .code(409)
          .send({ error: 'already_tracked', message: `${id} is already tracked` });
      }
      const [competitor] = await listCompetitors(db, id);
      if (!competitor) throw new Error(`competitor ${id} missing right after insert`);
      return reply.code(201).send(competitor);
    },
  );

  // Stops polling; the history stays and comes back if the competitor is added again.
  app.delete(
    '/api/competitors/:id',
    { schema: { params: IdParams, response: { 204: z.undefined(), 404: ErrorResponse } } },
    async (request, reply) => {
      const removed = await removeCompetitor(db, request.params.id);
      if (!removed) return reply.code(404).send({ error: 'not_found' });
      return reply.code(204).send();
    },
  );

  // The body is the brief's plain array; pagination rides on ?limit/?before and a header.
  app.get(
    '/api/competitors/:id/snapshots',
    {
      schema: {
        params: IdParams,
        querystring: SnapshotQuery,
        response: { 200: SnapshotList, 400: ErrorResponse, 404: ErrorResponse },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { limit, before } = request.query;
      const cursor = before === undefined ? null : decodeCursor(before);
      if (before !== undefined && cursor === null) {
        return reply.code(400).send({ error: 'bad_request', message: 'invalid cursor' });
      }
      if (!(await competitorExists(db, id))) return reply.code(404).send({ error: 'not_found' });
      const { snapshots, next } = await listSnapshots(db, id, { limit, before: cursor, dailyCap });
      if (next) void reply.header(NEXT_CURSOR_HEADER, encodeCursor(next));
      return snapshots;
    },
  );
  return Promise.resolve();
};
