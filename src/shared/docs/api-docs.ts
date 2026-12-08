import type { FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';

import { env } from '../config/env.js';

export interface ApiDocsOptions {
  /** Off in production: the Swagger UI and its dependencies are not loaded at all. */
  enabled: boolean;
  serverUrl: string;
  serverDescription: string;
}

/** Registers the OpenAPI spec (/docs/json) and the Swagger UI (/docs), only when enabled. */
export async function registerApiDocs(app: FastifyInstance, options: ApiDocsOptions): Promise<void> {
  if (!options.enabled) return;

  // Protect Swagger endpoints (UI and JSON spec) with basic auth if configured
  if (env.SWAGGER_USERNAME && env.SWAGGER_PASSWORD) {
    app.addHook('onRequest', async (request, reply) => {
      // Protect all /docs/* routes
      if (request.url.startsWith('/docs')) {
        const auth = request.headers.authorization;
        
        if (!auth || !auth.startsWith('Basic ')) {
          reply.header('WWW-Authenticate', 'Basic realm="Swagger Documentation"');
          reply.code(401).send({ error: 'Unauthorized' });
          return;
        }

        const credentials = Buffer.from(auth.slice(6), 'base64').toString('utf-8');
        const [username, password] = credentials.split(':');

        if (username !== env.SWAGGER_USERNAME || password !== env.SWAGGER_PASSWORD) {
          reply.header('WWW-Authenticate', 'Basic realm="Swagger Documentation"');
          reply.code(401).send({ error: 'Unauthorized' });
          return;
        }
      }
    });
  }

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.0',
      info: {
        title: 'Prumo API',
        description: 'Personal finance backend with household collaboration support',
        version: '1.0.0',
      },
      servers: [
        {
          url: options.serverUrl,
          description: options.serverDescription,
        },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
            description: 'Firebase ID Token',
          },
        },
      },
      tags: [
        { name: 'Health', description: 'Health check endpoints' },
        { name: 'Auth', description: 'Authentication endpoints' },
        { name: 'Users', description: 'User management endpoints' },
        { name: 'Households', description: 'Household management endpoints' },
        { name: 'Accounts', description: 'Account management endpoints' },
        { name: 'Categories', description: 'Transaction category endpoints' },
        { name: 'Transactions', description: 'Transaction management endpoints' },
        { name: 'Budgets', description: 'Budget management endpoints' },
        { name: 'Savings Goals', description: 'Savings goal endpoints' },
        { name: 'Recurring Transactions', description: 'Recurring transaction endpoints' },
        { name: 'Feedback', description: 'User feedback endpoints' },
        { name: 'People', description: 'People, shared expenses, balances and settlements' },
        { name: 'Devices', description: 'Device tokens for the Android capture app' },
        { name: 'Captures', description: 'Raw bank notification intake from the Android app' },
        { name: 'Open Finance', description: 'Read-only preview of the accounts linked through Meu Pluggy' },
      ],
    },
  });

  // Swagger UI with optional authentication
  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
    uiHooks: {
      onRequest: function (request, reply, next) {
        next();
      },
      preHandler: function (request, reply, next) {
        // Protect Swagger UI with basic auth if credentials are provided
        if (env.SWAGGER_USERNAME && env.SWAGGER_PASSWORD) {
          const auth = request.headers.authorization;
          
          if (!auth || !auth.startsWith('Basic ')) {
            reply.header('WWW-Authenticate', 'Basic realm="Swagger UI"');
            reply.code(401).send({ error: 'Unauthorized' });
            return;
          }

          const credentials = Buffer.from(auth.slice(6), 'base64').toString('utf-8');
          const [username, password] = credentials.split(':');

          if (username !== env.SWAGGER_USERNAME || password !== env.SWAGGER_PASSWORD) {
            reply.header('WWW-Authenticate', 'Basic realm="Swagger UI"');
            reply.code(401).send({ error: 'Unauthorized' });
            return;
          }
        }
        next();
      },
    },
    staticCSP: true,
    transformStaticCSP: (header) => header,
    transformSpecification: (swaggerObject, request, reply) => {
      return swaggerObject;
    },
    transformSpecificationClone: true,
  });
}
