import express from 'express';
import { readFileSync } from 'node:fs';
import compression from 'compression';
import 'dotenv/config';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import swaggerUi from 'swagger-ui-express';

import { errors } from 'celebrate';
import { connectDatabases } from './db/index.js';
import { logger } from './utils/logger.js';
import { registerImportSchedules } from './services/registerImportSchedules.js';
import { notFoundHandler } from './middleware/notFoundHandler.js';
import { errorHandler } from './middleware/errorHandler.js';
import { authenticate } from './middleware/authenticate.js';
import { swaggerSpec } from './config/swagger.js';
import { reverseSettlement } from './services/reverseLocation.js';

import authRoutes from './routes/authRoutes.js';
import salesRoutes from './routes/sales.routes.js';
import uploadRoutes from './routes/olgatorgUploadRoutes.js';
import googleDriveRoutes from './routes/olgatorgGoogleDriveRoutes.js';
import priceRoutes from './routes/olgatorgPriceRoutes.js';
import importRoutes from './routes/olgatorgImportRoutes.js';
import uploadPhotosRoutes from './routes/uploadPhotos.js';
import laskaDictionaryRoutes from './routes/laskaDictionaryRoutes.js';
import adminDictionariesRoutes from './routes/adminDictionariesRoutes.js';
import adminClientsRoutes from './routes/adminClientsRoutes.js';
import laskaUploadRoutes from './routes/laskaUploadRoutes.js';
import laskaEquipmentRoutes from './routes/laskaEquipmentRoutes.js';
import laskaPhotoReportRoutes from './routes/laskaPhotoReportRoutes.js';
import laskaPlanTargetsRoutes from './routes/laskaPlanTargetsRoutes.js';
import laskaImportRoutes from './routes/laskaImportRoutes.js';
import laskaCalendarRoutes from './routes/laskaCalendarRoutes.js';
import laskaRouteSalesRoutes from './routes/laskaRouteSalesRoutes.js';

import motivationRoutes from './modules/motivation/motivation.routes.js';
import receivablesRoutes from './modules/receivables/receivables.routes.js';

const app = express();
const PORT = process.env.PORT || 3000;
const APP_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

app.use(logger); // Логування запитів
app.use('/api/motivation', express.json({ limit: '8mb' }));
app.use(express.json({ limit: '1mb' })); // Дозволяє обробляти JSON в тілі запиту
app.use(cors()); // Дозволяє запити з будь-яких джерел
app.use(cookieParser()); // Дозволяє обробляти cookies
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));
app.get('/api-docs.json', (req, res) => {
  res.json(swaggerSpec);
});
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', version: APP_VERSION });
});

// Маршрут
app.use('/api/auth', authRoutes);
app.post('/api/location/reverse', authenticate, reverseSettlement);
app.use('/api/sales', compression({ threshold: 1024, level: 4 }), salesRoutes);
app.use('/api/motivation', motivationRoutes);
app.use('/api/laska/receivables', receivablesRoutes);
app.use('/api/laska/equipment', compression({ threshold: 1024, level: 4 }), laskaEquipmentRoutes);
app.use('/api/laska/photo-reports', laskaPhotoReportRoutes);
app.use('/api/laska/plan-targets', laskaPlanTargetsRoutes);
app.use('/api/laska/calendar', laskaCalendarRoutes);
app.use('/api/laska/route-sales', compression({ threshold: 1024, level: 4 }), laskaRouteSalesRoutes);

app.use('/api/upload', uploadRoutes);
app.use('/api/upload/photos', uploadPhotosRoutes);
app.use('/api/google-drive', googleDriveRoutes);
app.use('/api/prices', priceRoutes);
app.use('/api/imports', importRoutes);
app.use('/api/laska/dictionary', laskaDictionaryRoutes);
app.use('/api/admin/dictionaries', adminDictionariesRoutes);
app.use('/api/admin/clients', adminClientsRoutes);
app.use('/api/laska/upload', laskaUploadRoutes);
app.use('/api/laska/imports', laskaImportRoutes);

app.get('/', (req, res) => {
  res.json({
    message: 'SODA API працює',
  });
});

app.use(notFoundHandler); // Обробка неіснуючих маршрутів
app.use(errors()); // Обробка помилок валідації від celebrate
app.use(errorHandler); // Глобальний обробник помилок

try {
  await connectDatabases();
  registerImportSchedules();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Сервер запущено на порту ${PORT}`);
  });
} catch (error) {
  console.error('Помилка підключення до БД:', error);
  process.exit(1);
}
