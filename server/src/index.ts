import 'dotenv/config';
import express, { Request, Response, ErrorRequestHandler, NextFunction } from 'express';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { apiGeneralLimiter } from './middleware/rate-limiter.middleware';
import { errorHandler, notFoundHandler } from './middleware/error.middleware';

import authRoutes from './modules/auth/auth.routes';
import { createI18nRouter } from './modules/i18n/i18n.routes';
import posRoutes from './modules/pos/pos.routes';
import { inventoryRouter } from './modules/inventory/inventory.routes';
import schemeRouter from './modules/schemes/scheme.routes';
import wholesalerRoutes from './modules/wholesaler/wholesaler.routes';
import networkRoutes from './modules/wholesaler/network.routes';
import cartRoutes from './modules/cart/cart.routes';
import chatRoutes from './modules/chat/chat.routes';
import deliveryRoutes from './modules/delivery/delivery.routes';
import ledgerRoutes from './modules/ledger/ledger.routes';
import invoiceRoutes from './modules/invoice/invoice.routes';
import orderLifecycleRoutes from './modules/orders/order-lifecycle.routes';
import returnBucketRoutes from './modules/returns/return-bucket.routes';
import reportsRoutes from './modules/reports/reports.routes';
import subscriptionRoutes, { subscriptionWebhookRouter } from './modules/subscriptions/subscription.routes';
import syncRoutes from './modules/sync/sync.routes';
import notificationRoutes from './modules/notifications/notification.routes';
import { adminSupportRouter, supportRouter } from './modules/support/support.routes';
import { startAdminMailWorker } from './modules/admin/admin-operations';
import { adminRouter } from './modules/admin/admin.routes';
import { publicSiteRouter } from './modules/admin/admin-features';
import { engagementRouter } from './modules/engagement/engagement.routes';
import { registerChatGateway } from './modules/chat/chat.gateway';
import { prisma } from './db';
import { validateProductionEnvironment } from './config/env';


validateProductionEnvironment();

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);

const PORT = process.env.PORT || 5000;
const configuredFrontendOrigin = process.env.FRONTEND_URL?.trim();
if (process.env.NODE_ENV === 'production' && !configuredFrontendOrigin) {
  throw new Error('FRONTEND_URL must be set to the public HTTPS frontend origin');
}
const FRONTEND_ORIGIN = configuredFrontendOrigin || 'http://localhost:5173';
const frontendUrl = new URL(FRONTEND_ORIGIN);
if (frontendUrl.origin !== FRONTEND_ORIGIN || (process.env.NODE_ENV === 'production' && frontendUrl.protocol !== 'https:')) {
  throw new Error('FRONTEND_URL must be a valid origin without a trailing slash and use HTTPS in production');
}

// Security Middleware (OWASP Hardening)
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'", 'ws:', 'wss:'],
      },
    },
    frameguard: { action: 'deny' },
    noSniff: true,
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
    },
    hidePoweredBy: true,
  })
);

// General API Rate Limiting (Baseline DDoS & brute-force throttling)
app.use('/api/v1', apiGeneralLimiter);

// Middleware
app.use(cors({ origin: FRONTEND_ORIGIN, credentials: true }));
// Parse and capture the original webhook bytes before the general JSON parser and cookie-origin checks.
app.use('/api/v1/subscriptions', subscriptionWebhookRouter);
const parseCookies = cookieParser();
app.use(parseCookies);
app.use('/api/v1', (req, res, next) => {
  const origin = req.get('origin');
  const safeMethod = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (!safeMethod && (origin || req.cookies?.token) && origin !== FRONTEND_ORIGIN) {
    res.status(403).json({ success: false, error: 'Request origin is not allowed', code: 'FORBIDDEN_ORIGIN' });
    return;
  }
  next();
});
app.use('/api/v1/support', express.json({ limit: '1mb' }));
app.use(express.json());

// Realtime Gateway Server
const io = new SocketIOServer(server, {
  pingTimeout: 60000,
  pingInterval: 25000,
  cors: {
    origin: [FRONTEND_ORIGIN],
    methods: ['GET', 'POST'],
    credentials: true,
  },
});

// Attach io to express app for REST controller access
app.set('io', io);

// Register Socket.io Event Gateway
io.engine.use((req: http.IncomingMessage, res: http.ServerResponse, next: NextFunction) => {
  parseCookies(req as Request, res as Response, next);
});
registerChatGateway(io, FRONTEND_ORIGIN);

// API Routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/i18n', createI18nRouter());
app.use('/api/v1/pos', posRoutes);
app.use('/api/v1/inventory', inventoryRouter);
app.use('/api/v1/schemes', schemeRouter);
app.use('/api/v1/wholesaler', wholesalerRoutes);
app.use('/api/v1/wholesalers', wholesalerRoutes);
app.use('/api/v1/network', networkRoutes);
app.use('/api/v1/cart', cartRoutes);
app.use('/api/v1', chatRoutes);
app.use('/api/v1', deliveryRoutes);
app.use('/api/v1/ledger', ledgerRoutes);
app.use('/api/v1/invoices', invoiceRoutes);
app.use('/api/v1/orders', orderLifecycleRoutes);
app.use('/api/v1/returns', returnBucketRoutes);
app.use('/api/v1/reports', reportsRoutes);
app.use('/api/v1/subscriptions', subscriptionRoutes);
app.use('/api/v1/sync', syncRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/support', supportRouter);
app.use('/api/v1/admin/support', adminSupportRouter);
app.use('/api/v1/admin', adminRouter);
app.use('/api/v1/site', publicSiteRouter);
app.use('/api/v1/engagement', engagementRouter);


// Health & System Info Route
app.get('/api/v1/health', (_req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    data: {
      service: 'SharVin Unified API',
      status: 'healthy',
      timestamp: new Date().toISOString(),
      supportedClients: ['Web', 'Android', 'Windows'],
    },
    error: null,
  });
});

app.get('/api/v1/health/ready', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ success: true, data: { status: 'ready', db: 'connected', timestamp: new Date().toISOString() } });
  } catch {
    res.status(503).json({ success: false, data: { status: 'unready', db: 'unavailable', timestamp: new Date().toISOString() } });
  }
});

// Centralized error handling (must be registered after all routes)
app.use(notFoundHandler);

export async function startServer(port = Number(PORT), host = '0.0.0.0') {
  const sentryDsn = process.env.SENTRY_DSN?.trim();
  if (sentryDsn) {
    // @ts-ignore -- Optional SDK: install @sentry/node before enabling SENTRY_DSN.
    const Sentry = await import('@sentry/node');
    Sentry.init({
      dsn: sentryDsn,
      environment: process.env.NODE_ENV || 'development',
      sendDefaultPii: false,
      // Errors are captured by the explicit middleware below.
      integrations: [Sentry.expressIntegration({ shouldHandleError: false })],
    });

    // First error middleware: capture before the application formats the response.
    const sentryErrorHandler: ErrorRequestHandler = (error, _req, _res, next) => {
      const status = Number(error?.statusCode ?? error?.status ?? 500);
      if (!Number.isFinite(status) || status >= 500) {
        try {
          Sentry.captureException(error);
        } catch {
          console.error('[SharVin Server] Error tracking could not capture an exception.');
        }
      }
      next(error);
    };
    app.use(sentryErrorHandler);
  }
  app.use(errorHandler);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  startAdminMailWorker();
  return { server, io, frontendOrigin: FRONTEND_ORIGIN };
}

if (require.main === module) {
  void startServer().then(({ server }) => {
    const address = server.address();
    const port = typeof address === 'object' ? address?.port : PORT;
    console.log(`[SharVin Server] API health available at http://127.0.0.1:${port}/api/v1/health`);
  }).catch((error: unknown) => {
    console.error('[SharVin Server] Startup failed:', error);
    process.exitCode = 1;
  });
}
