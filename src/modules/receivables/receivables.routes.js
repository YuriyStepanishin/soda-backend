import { Router } from 'express';
import { z } from 'zod';
import { receivablesFilters } from './receivables.filters.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireReceivablesAccess } from './receivables.domain.js';
import { receivablesRepository, processReceivablesImports } from './receivables.service.js';
const router = Router();
const invoiceKey = z.object({
  id: z.coerce.number().int().positive().max(2147483647),
  date: z.iso.date().refine(date => !date.startsWith('0000-')),
  number: z.string().min(1).max(200),
  store: z.string().min(1).max(500),
  route: z.string().min(1).max(200),
});
router.use(authenticate, requireReceivablesAccess);
router.use((req,res,next) => {res.set('Cache-Control','no-store');next();});
router.get('/',async(req,res,next) => {
  try {
    const parsed = receivablesFilters.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({message:'Некоректні фільтри дебіторки'});
    res.json(await receivablesRepository.read(req.user,parsed.data));
  } catch(error) {next(error);}
});
router.get('/invoices/:id', async (req, res, next) => {
  const parsed = invoiceKey.safeParse({ ...req.query, id: req.params.id });
  if (!parsed.success) return res.status(400).json({ message: 'Некоректні реквізити накладної' });
  try {
    const invoice = await receivablesRepository.readInvoice(req.user, parsed.data);
    if (!invoice) return res.status(404).json({ message: 'Накладна недоступна. Оновіть список дебіторки.' });
    return res.json(invoice);
  } catch (error) { return next(error); }
});
router.post('/import',async(req,res,next) => {
  if (!['admin','manager'].includes(req.user.role)) return res.status(403).json({message:'Імпорт доступний керівнику та адміністратору'});
  try {res.json(await processReceivablesImports());} catch(error) {next(error);}
});
export default router;
