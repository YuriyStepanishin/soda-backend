import { Router } from 'express';
import { getPool } from '../db/index.js';
import { salesResponseCache } from '../middleware/salesResponseCache.js';
import { authenticate } from '../middleware/authenticate.js';
import { validateSalesTenantHeader, resolveSalesTenant } from '../middleware/tenant.js';
import { isValidId } from '../middleware/isValidId.js';
import { dispatchSalesOperation } from '../modules/sales/sales.controller.js';
import { getSalesComparison } from '../modules/sales/salesComparison.controller.js';

const router = Router();
const withSalesTenant = [validateSalesTenantHeader, authenticate, resolveSalesTenant()];

// Persistent revision advances after a committed sales import or dictionary sync.
router.get('/revision', ...withSalesTenant, async (req, res, next) => {
  try {
    const result = await getPool(req.salesTenant).query(
      "SELECT to_regclass('public.soda_data_revision') AS table_name"
    );
    let revision = 0;
    if (result.rows[0]?.table_name) {
      const current = await getPool(req.salesTenant).query(
        "SELECT revision FROM public.soda_data_revision WHERE id = 1"
      );
      revision = Number(current.rows[0]?.revision ?? 0);
    }
    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, revision });
  } catch (error) { next(error); }
});

router.get('/summary', ...withSalesTenant, dispatchSalesOperation('summary'));
router.get('/by-days/filters', ...withSalesTenant, dispatchSalesOperation('byDaysFilters'));
router.get('/by-days', ...withSalesTenant, dispatchSalesOperation('byDays'));
router.get('/history', ...withSalesTenant, dispatchSalesOperation('history'));
router.get('/route-history/batch', ...withSalesTenant, (req, res, next) => {
  if (req.salesTenant !== 'laska' || req.query.view !== 'details-batch') {
    return res.status(400).json({ success: false, message: 'LASKA details-batch required' });
  }
  res.set('Cache-Control', 'private, no-store');
  return next();
}, dispatchSalesOperation('routeHistory'));
router.get(
  '/route-history',
  ...withSalesTenant,
  dispatchSalesOperation('routeHistory'),
);

router.get(
  '/drilldown',
  ...withSalesTenant,
  dispatchSalesOperation('drilldown'),
);
router.get('/compare', ...withSalesTenant, salesResponseCache.middleware, getSalesComparison);
router.get('/report', ...withSalesTenant, salesResponseCache.middleware, dispatchSalesOperation('report'));
router.get('/stores', ...withSalesTenant, dispatchSalesOperation('stores'));
router.get('/products', ...withSalesTenant, dispatchSalesOperation('products'));
router.get('/dates', ...withSalesTenant, dispatchSalesOperation('dates'));
router.get(
  '/hierarchy',
  ...withSalesTenant,
  dispatchSalesOperation('hierarchy'),
);
router.get('/filters', ...withSalesTenant, salesResponseCache.middleware, dispatchSalesOperation('filters'));
router.get('/', ...withSalesTenant, dispatchSalesOperation('list'));
router.get(
  '/:salesId',
  ...withSalesTenant,
  isValidId,
  dispatchSalesOperation('getById'),
);

export default router;
