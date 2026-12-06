import fastifyStatic from '@fastify/static';
import { HealthResponse } from '@competitor-pulse/contract';
import Fastify, { type FastifyError } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { apiRoutes, type ApiDeps } from './api-routes.ts';

export type AppDeps = {
  checkDatabase: () => Promise<boolean>;
  /** Directory with the built frontend, or null to serve the API only. */
  staticDir: string | null;
  /** Pino log level; omit to disable logging (tests). */
  logLevel?: string;
  /** The competitors/snapshots API; omitted in tests that only exercise the shell. */
  api?: ApiDeps;
};

// A request for a page (not an API call or a file such as /assets/app.js) gets the SPA shell.
const isPageRequest = (method: string, url: string): boolean =>
  method === 'GET' && !url.startsWith('/api/') && !/\.[a-z0-9]+(?:\?|$)/i.test(url);

export async function buildApp(deps: AppDeps) {
  const app = Fastify({
    logger: deps.logLevel ? { level: deps.logLevel } : false,
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.setErrorHandler<FastifyError>((error, request, reply) => {
    if (hasZodFastifySchemaValidationErrors(error)) {
      return reply.code(400).send({ error: 'bad_request', message: error.message });
    }
    const status = typeof error.statusCode === 'number' ? error.statusCode : 500;
    if (status >= 500) {
      request.log.error({ err: error }, 'request failed');
      return reply.code(500).send({ error: 'internal_error' });
    }
    return reply.code(status).send({ error: error.code ?? 'error', message: error.message });
  });

  app.get(
    '/api/health',
    { schema: { response: { 200: HealthResponse, 503: HealthResponse } } },
    async (_request, reply) => {
      const databaseOk = await deps.checkDatabase();
      return reply.code(databaseOk ? 200 : 503).send({
        status: databaseOk ? 'ok' : 'degraded',
        database: databaseOk ? 'ok' : 'unreachable',
      });
    },
  );

  if (deps.api) await app.register(apiRoutes, deps.api);

  const { staticDir } = deps;
  if (staticDir) {
    await app.register(fastifyStatic, { root: staticDir });
  }
  app.setNotFoundHandler((request, reply) => {
    if (staticDir && isPageRequest(request.method, request.url)) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'not_found' });
  });

  return app;
}
