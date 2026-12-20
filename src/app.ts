import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { env } from './shared/config/env.js';
import { logger } from './shared/utils/logger.js';
import { db } from './shared/db/client.js';
import type { HonoEnv } from './shared/types/index.js';
import { getCache } from './shared/cache/index.js';
import { onError } from './shared/middleware/errorHandler.js';
import { createLimiter } from './shared/middleware/rateLimiter.js';

import { tenantRoutes } from './modules/tenants/tenant.routes.js';
import { userRoutes } from './modules/users/user.routes.js';
import { productRoutes } from './modules/products/product.routes.js';
import { cartRoutes } from './modules/cart/cart.routes.js';
import { orderRoutes } from './modules/orders/order.routes.js';
import { subscriptionRoutes } from './modules/subscriptions/subscription.routes.js';
import { manifestRoutes } from './modules/manifests/manifest.routes.js';
import { paymentRoutes } from './modules/payments/payment.routes.js';
import { expenseRoutes } from './modules/expenses/expense.routes.js';
import { invoiceRoutes } from './modules/invoices/invoice.routes.js';
import { adminRoutes } from './modules/admin/admin.routes.js';
import { areaRoutes } from './modules/areas/area.routes.js';
import { agentRoutes } from './modules/agents/agent.routes.js';
import { holidayRoutes } from './modules/holidays/holiday.routes.js';
import { complaintRoutes } from './modules/complaints/complaint.routes.js';
import { returnRoutes } from './modules/returns/return.routes.js';
import { supplierRoutes } from './modules/suppliers/supplier.routes.js';
import { milkCollectionRoutes } from './modules/milk-collections/milkCollection.routes.js';
import { milkInventoryRoutes } from './modules/milk-inventory/milkInventory.routes.js';
import { wholesaleBuyerRoutes } from './modules/wholesale-buyers/wholesaleBuyer.routes.js';
import { wholesaleSaleRoutes } from './modules/wholesale-sales/wholesaleSale.routes.js';
import { supplierPaymentRoutes } from './modules/supplier-payments/supplierPayment.routes.js';
import { permissionRoutes } from './modules/permissions/permission.routes.js';
import { contactRoutes } from './modules/contact/contact.routes.js';
import { transactionRoutes } from './modules/transactions/transaction.routes.js';
import { deliveryRoutes } from './modules/deliveries/delivery.routes.js';
import { utilsRoutes } from './modules/utils/utils.routes.js';
import { upiRoutes } from './modules/upi/upi.routes.js';
import { sseRoutes } from './modules/sse/sse.routes.js';
import { cronRoutes } from './modules/cron/cron.routes.js';
import { uploadRoutes } from './modules/uploads/upload.routes.js';
import { serveImage } from './modules/uploads/upload.controller.js';
import { whatsappRoutes } from './modules/whatsapp/whatsapp.routes.js';

// Pure route assembly â€” no I/O, no side effects. Safe to import anywhere
// (tests, Cloudflare Workers) without connecting to the database.
export function createApp() {
  const app = new Hono<HonoEnv>();

  app.use(
    '*',
    cors({
      origin: (origin) => {
        const allowedOrigins = env.allowedOrigins;
        if (allowedOrigins.includes(origin)) return origin;
        if (
          allowedOrigins.length === 0 &&
          env.nodeEnv !== 'production' &&
          /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin)
        ) {
          return origin;
        }
        return undefined;
      },
      credentials: true,
    }),
  );
  app.use('*', async (c, next) => {
    c.set('requestId', randomUUID());
    const start = Date.now();
    await next();
    logger.info({ method: c.req.method, path: c.req.path, status: c.res.status, ms: Date.now() - start });
  });

  const authLimiter = createLimiter(100, 15 * 60 * 1000);
  const contactLimiter = createLimiter(5, 60 * 60 * 1000);
  const utilsLimiter = createLimiter(30, 15 * 60 * 1000);

  app.get('/', (c) => c.json({ name: 'Farmilky API', version: '2.0.0' }));
  app.get('/health', async (c) => {
    try {
      await db.execute(sql`SELECT 1`);
      let redis: unknown = 'n/a';
      if (env.redisUrl) {
        try {
          await getCache().exists('health-check');
          redis = 'ok';
        } catch {
          redis = 'down';
        }
      }
      return c.json({ status: 'ok', db: 'ok', redis });
    } catch {
      return c.json({ status: 'error', db: 'down' }, 503);
    }
  });

  app.route('/api/tenants', tenantRoutes);
  app.use('/api/users/*', authLimiter);
  app.route('/api/users', userRoutes);
  app.route('/api/products', productRoutes);
  app.route('/api/cart', cartRoutes);
  app.route('/api/orders', orderRoutes);
  app.route('/api/deliveries', deliveryRoutes);
  app.route('/api/subscriptions', subscriptionRoutes);
  app.route('/api/manifests', manifestRoutes);
  app.route('/api/payments', paymentRoutes);
  app.route('/api/expenses', expenseRoutes);
  app.route('/api/invoices', invoiceRoutes);
  app.route('/api/admin', adminRoutes);
  app.route('/api/areas', areaRoutes);
  app.route('/api/agents', agentRoutes);
  app.route('/api/holidays', holidayRoutes);
  app.route('/api/complaints', complaintRoutes);
  app.route('/api/returns', returnRoutes);
  app.route('/api/suppliers', supplierRoutes);
  app.route('/api/milk-collections', milkCollectionRoutes);
  app.route('/api/milk-inventory', milkInventoryRoutes);
  app.route('/api/wholesale/buyers', wholesaleBuyerRoutes);
  app.route('/api/wholesale/sales', wholesaleSaleRoutes);
  app.route('/api/supplier-payments', supplierPaymentRoutes);
  app.route('/api/permissions', permissionRoutes);
  app.route('/api/transactions', transactionRoutes);
  app.route('/api/cron', cronRoutes);
  app.route('/api/sse', sseRoutes);
  app.route('/api/whatsapp', whatsappRoutes);

  app.use('/api/contact/*', contactLimiter);
  app.route('/api/contact', contactRoutes);
    app.use('/api/utils/*', utilsLimiter);
  app.route('/api/utils', utilsRoutes);

  // Public image proxy â€” serves R2 images through authenticated backend access.
  // Must be registered BEFORE uploadRoutes to bypass the auth/adminOnly middleware.
  app.get('/api/upload/image/serve', serveImage);
  app.route('/api/upload', uploadRoutes);

  app.route('/', upiRoutes);

  app.notFound((c) => c.json({ success: false, message: 'Not found' }, 404));
  app.onError(onError);

  return app;
}
