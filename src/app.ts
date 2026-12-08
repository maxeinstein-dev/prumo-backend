import type { ZipArchive } from './shared/xlsx/zip.js';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';

import { env, isProduction, isLocalAuth } from './shared/config/env.js';
import { initializeFirebase } from './shared/config/firebase.js';
import { connectDatabase, disconnectDatabase, prisma } from './shared/db/prisma.js';
import { runMigrations, shouldRunStartupMigrations } from './shared/db/migrations.js';
import { registerApiDocs } from './shared/docs/api-docs.js';
import { errorHandler } from './shared/errors/error-handler.js';

// Routes
import { authRoutes } from './modules/auth/index.js';
import { userRoutes } from './modules/users/index.js';
import { householdRoutes } from './modules/households/index.js';
import { accountRoutes } from './modules/accounts/index.js';
import { categoryRoutes } from './modules/categories/index.js';
import { categoryGroupRoutes } from './modules/category-groups/index.js';
import { transactionRoutes } from './modules/transactions/index.js';
import { importRoutes } from './modules/transactions/import.routes.js';
import { maxfinImportRoutes } from './modules/transactions/maxfin-import.routes.js';
import { maxfinExportRoutes } from './modules/transactions/maxfin-export.routes.js';
import { cardOfxImportRoutes } from './modules/transactions/card-ofx-import.routes.js';
import { budgetRoutes } from './modules/budgets/index.js';
import { savingsGoalRoutes } from './modules/savings-goals/index.js';
import { investmentRoutes } from './modules/investments/investments.routes.js';
import { recurringTransactionRoutes } from './modules/recurring-transactions/index.js';
import { feedbackRoutes } from './modules/feedback/index.js';
import { notificationRoutes } from './modules/notifications/index.js';
import { dashboardRoutes } from './modules/dashboard/index.js';
import { deviceRoutes } from './modules/devices/index.js';
import { captureRoutes } from './modules/captures/index.js';
import { openFinanceRoutes } from './modules/open-finance/index.js';
import { reviewRoutes } from './modules/review/index.js';
import { buildCommit } from './shared/utils/buildInfo.js';
import { registerDbHealthRoute } from './shared/health/db-health.js';
import { checkCorsOrigin } from './shared/utils/cors-origin.js';
import { payrollRoutes } from './modules/payroll/index.js';
import { organizeRoutes, peopleRoutes, settlementRoutes, transactionSharesRoutes } from './modules/people/index.js';

/**
 * Build the Fastify application
 */
export async function buildApp(): Promise<FastifyInstance> {
  console.log('🔨 Building Fastify application...');
  
  const app = Fastify({
    logger: {
      level: isProduction ? 'info' : 'debug',
      transport: isProduction
        ? undefined
        : {
            target: 'pino-pretty',
            options: {
              translateTime: 'HH:MM:ss Z',
              ignore: 'pid,hostname',
            },
          },
    },
    trustProxy: true,
  });

  console.log('✅ Fastify instance created');

  // ============================================================================
  // HEALTH CHECK (registered FIRST, before any plugins or routes)
  // ============================================================================

  console.log('📋 Registering health check endpoint...');
  app.get('/health', {
    schema: {
      description: 'Health check endpoint',
      tags: ['Health'],
      response: {
        200: {
          type: 'object',
          properties: {
            status: { type: 'string', example: 'ok' },
            timestamp: { type: 'string', format: 'date-time' },
            uptime: { type: 'number', description: 'Server uptime in seconds' },
            commit: { type: 'string', nullable: true, description: 'Short hash of the deployed commit, when the host provides it' },
          },
        },
      },
    },
  }, async (request, reply) => {
    return reply.code(200).send({
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      commit: buildCommit(),
    });
  });
  console.log('✅ Health check endpoint registered at /health');

  // ============================================================================
  // PLUGINS
  // ============================================================================

  // Swagger/OpenAPI documentation: not served in production
  await registerApiDocs(app, {
    enabled: !isProduction,
    serverUrl: `http://localhost:${env.PORT}`,
    serverDescription: 'Development server',
  });

  // CORS
  // Hosts are compared exactly (see checkCorsOrigin): local hosts, recta.app and its subdomains, ALLOWED_ORIGINS.
  await app.register(cors, {
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps or curl requests)
      if (!origin) {
        if (isProduction) {
          console.log('[CORS] Allowing request with no origin');
        }
        callback(null, true);
        return;
      }

      const decision = checkCorsOrigin(origin, { isProduction, allowedOrigins: env.ALLOWED_ORIGINS });
      if (decision.allowed) {
        if (isProduction) {
          console.log(`[CORS] Allowing origin (${decision.reason}): ${origin}`);
        }
        callback(null, true);
        return;
      }

      // Reject if none of the above conditions match
      console.warn(`[CORS] Rejecting origin: ${origin}`);
      callback(new Error('Not allowed by CORS'), false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  });

  // Security headers
  await app.register(helmet, {
    contentSecurityPolicy: isProduction ? {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
      },
    } : false,
  });

  // Rate limiting
  await app.register(rateLimit, {
    max: env.RATE_LIMIT_MAX,
    timeWindow: env.RATE_LIMIT_WINDOW_MS,
    keyGenerator: (request) => {
      // Use Firebase UID if available, otherwise IP
      return request.authUser?.uid || request.ip;
    },
  });

  // Database health check. Registered after the rate limit on purpose: /health is registered before it and is not
  // limited, while this one wakes the database, so it must be.
  await registerDbHealthRoute(app, prisma);

  // Multipart (file uploads — used by POST /transactions/import/preview)
  await app.register(multipart, {
    limits: { fileSize: 5 * 1024 * 1024 },
  });

  // ============================================================================
  // ERROR HANDLING
  // ============================================================================

  app.setErrorHandler(errorHandler);

  app.get('/', async () => {
    return {
      name: 'Recta API',
      version: '1.0.0',
      ...(isProduction ? {} : { documentation: '/docs', openApiSpec: '/docs/json' }),
    };
  });

  // ============================================================================
  // ROUTES
  // ============================================================================

  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(userRoutes, { prefix: '/users' });
  await app.register(householdRoutes, { prefix: '/households' });
  await app.register(accountRoutes, { prefix: '/accounts' });
  await app.register(categoryRoutes, { prefix: '/categories' });
  await app.register(categoryGroupRoutes, { prefix: '/category-groups' });
  await app.register(transactionRoutes, { prefix: '/transactions' });
  await app.register(importRoutes, { prefix: '/transactions' });
  await app.register(maxfinImportRoutes, { prefix: '/transactions' });
  await app.register(cardOfxImportRoutes, { prefix: '/transactions' });
  await app.register(transactionSharesRoutes, { prefix: '/transactions' });
  await app.register(peopleRoutes, { prefix: '/people' });
  await app.register(organizeRoutes, { prefix: '/people' });
  await app.register(settlementRoutes, { prefix: '/settlements' });
  await app.register(payrollRoutes, { prefix: '/payroll' });
  await app.register(budgetRoutes, { prefix: '/budgets' });
  await app.register(savingsGoalRoutes, { prefix: '/savings-goals' });
  await app.register(investmentRoutes, { prefix: '/investments' });
  await app.register(recurringTransactionRoutes, { prefix: '/recurring-transactions' });
  await app.register(feedbackRoutes, { prefix: '/feedback' });
  await app.register(notificationRoutes, { prefix: '/notifications' });
  await app.register(dashboardRoutes, { prefix: '/dashboard' });
  await app.register(deviceRoutes, { prefix: '/devices' });
  await app.register(captureRoutes, { prefix: '/captures' });
  await app.register(openFinanceRoutes, { prefix: '/open-finance' });
  await app.register(reviewRoutes, { prefix: '/review' });
  await app.register(maxfinExportRoutes, { prefix: '/export' });

  return app;
}

/**
 * Start the server
 */
export async function startServer(): Promise<void> {
  let app: FastifyInstance | null = null;

  try {
    // Build app FIRST - this registers /health route immediately
    app = await buildApp();

    // Railway provides PORT via environment variable
    const port = Number(process.env.PORT) || env.PORT;
    
    console.log(`📡 Starting server on port ${port}...`);
    console.log(`   PORT env var: ${process.env.PORT || 'not set'}`);
    console.log(`   Using port: ${port}`);
    
    // Start server IMMEDIATELY so health check can respond
    await app.listen({
      port,
      host: '0.0.0.0',
    });

    console.log(`
🚀 Recta API is running!
   
   Port:       ${port}
   Health:     http://0.0.0.0:${port}/health
   Environment: ${env.NODE_ENV}
`);

    // Initialize services AFTER server is listening (non-blocking)
    // This allows health check to work even if these fail
    setImmediate(async () => {
      // Migrations on start only when asked (FIRST_RUN=true). The deploy migrates in the build command, through the
      // direct connection; migrating here too went through the pooler and left the advisory lock held.
      if (shouldRunStartupMigrations(process.env)) {
        try {
          console.log('🚀 Running database migrations...');
          await runMigrations();
          console.log('✅ Migrations completed successfully');
        } catch (error) {
          console.error('❌ Failed to run migrations:', error);
          if (error instanceof Error) {
            console.error('Migration error details:', error.message);
            console.error('Stack:', error.stack);
          }
          // Don't exit - allow server to start and respond to health checks
          // Migrations can be retried manually or on next deploy
          console.warn('⚠️  Server will continue running despite migration failure');
          console.warn('⚠️  Health check will still respond, but some features may not work');
        }
      }

      if (isLocalAuth) {
        console.log('🔧 AUTH_MODE=local — skipping Firebase initialization');
      } else {
        try {
          console.log('🔧 Initializing Firebase...');
          initializeFirebase();
          console.log('✅ Firebase initialized');
        } catch (error) {
          console.error('⚠️  Firebase initialization failed:', error);
          // Don't exit - server can still respond to health checks
        }
      }

      try {
        console.log('🔧 Connecting to database...');
        await connectDatabase();
        console.log('✅ Database connected');
        // Carteira L17b/L17c: a daily check of the sectors suggested from public data, downloading only what is missing
        // or older than a week (also now, at boot). Never blocks the server; SECTOR_SUGGESTIONS=off turns it off.
        if (env.NODE_ENV !== 'test' && process.env.SECTOR_SUGGESTIONS !== 'off') {
          const [{ default: cron }, { refreshSectorSuggestions, startSectorSuggestions }, { refreshFiiData, startFiiData }, { refreshStockData, startStockData }] = await Promise.all([
            import('node-cron'),
            import('./modules/investments/sector-suggestions.loader.js'),
            import('./modules/investments/fii-data.loader.js'),
            import('./modules/investments/stock-data.loader.js'),
          ]);
          // Carteira L21: the companies load right after the FIIs, with the COTAHIST those already read.
          const withStocks = async (r: Awaited<ReturnType<typeof refreshFiiData>>) => {
            const s = await refreshStockData({ liquidity: r.cotahist });
            console.log(`[stock-data] after the FIIs: ${s.ok ? `${s.companies} tickers, ${s.years} years` : 'kept the tables'}${s.warnings.length ? ` (${s.warnings.join('; ')})` : ''}`);
            return r;
          };
          const schedule = (expression: string, task: () => void) => cron.schedule(expression, task, { timezone: 'UTC' });
          // Carteira L19: the numbers of the FIIs (answers of the rating) ride on the informe the sector job downloads;
          // a daily check fills them on its own only when they are empty or older than eight days.
          void startSectorSuggestions({
            schedule,
            // The FIIs load after the sectors finish, never at the same time (the server has little memory).
            refresh: async () => {
              let mensal: { year: number; zip: ZipArchive } | null = null;
              const sectors = await refreshSectorSuggestions({ onInformeMensal: async (year, zip) => void (mensal = { year, zip }) });
              if (mensal) {
                const r = await refreshFiiData({ mensal }).then(withStocks);
                console.log(`[fii-data] with the sectors: ${r.ok ? `${r.funds} FIIs, ${r.months} informes` : 'kept the tables'}${r.warnings.length ? ` (${r.warnings.join('; ')})` : ''}`);
              }
              return sectors;
            },
          })
            .then(() => startFiiData({ schedule, refresh: () => refreshFiiData().then(withStocks) }))
            .then(() => startStockData({}));
        }
      } catch (error) {
        console.error('⚠️  Database connection failed:', error);
        // Don't exit - server can still respond to health checks
      }
    });
  } catch (error) {
    console.error('❌ Failed to start server:', error);
    if (error instanceof Error) {
      console.error('Error details:', error.message);
      console.error('Stack:', error.stack);
    }
    process.exit(1);
  }

  // Graceful shutdown
  const shutdown = async () => {
    console.log('\n📴 Shutting down gracefully...');

    if (app) {
      await app.close();
    }
    await disconnectDatabase();

    console.log('👋 Server stopped');
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}


