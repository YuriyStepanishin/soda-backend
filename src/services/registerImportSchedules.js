import { syncWeeklyPrice } from './laskaWeeklyPrice.js';
import { processGoogleDriveImports } from './olgatorgProcessGoogleDriveImports.js';
import { processLaskaGoogleDriveImports } from './laskaProcessGoogleDriveImports.js';
import { scheduleImport } from '../utils/scheduleImport.js';
import { processReceivablesImports } from '../modules/receivables/receivables.service.js';
import { importProducts } from './laskaDictionaryService.js';

const isEnabled = (value, defaultValue) =>
  (value || defaultValue).toLowerCase() === 'true';

export const registerImportSchedules = () => {
  const timezone = process.env.DB_TIMEZONE;
  const startedAt = new Date();
  process.env.TZ = process.env.TZ || timezone;

  scheduleImport({
    enabled: Boolean(process.env.LASKA_DICTIONARIES_FOLDER_ID)
      && isEnabled(process.env.LASKA_WEEKLY_PRICE_CRON_ENABLED, 'true'),
    schedule: '*/5 * * * *',
    timezone: timezone || 'Europe/Kyiv',
    label: 'LASKA Weekly Price',
    run: syncWeeklyPrice,
  });

  scheduleImport({
    enabled: isEnabled(process.env.LASKA_RECEIVABLES_CRON_ENABLED, 'true'),
    schedule: process.env.LASKA_RECEIVABLES_CRON_SCHEDULE || '*/5 * * * *',
    timezone: timezone || 'Europe/Kyiv',
    label: 'LASKA Receivables Cron',
    run: processReceivablesImports,
  });

  scheduleImport({
    enabled: isEnabled(process.env.IMPORT_CRON_ENABLED, 'true'),
    schedule: process.env.IMPORT_CRON_SCHEDULE || '*/5 * * * *',
    timezone,
    label: 'OLGATORG Import Cron',
    run: processGoogleDriveImports,
  });

  scheduleImport({
    enabled: isEnabled(process.env.LASKA_IMPORT_CRON_ENABLED, 'true'),
    schedule: process.env.LASKA_IMPORT_CRON_SCHEDULE || '*/5 * * * *',
    timezone,
    label: 'LASKA Import Cron',
    run: processLaskaGoogleDriveImports,
  });

  scheduleImport({
    enabled: Boolean(process.env.LASKA_DICTIONARIES_FOLDER_ID)
      && isEnabled(process.env.LASKA_PRODUCT_DICTIONARY_CRON_ENABLED, 'true'),
    schedule: process.env.LASKA_PRODUCT_DICTIONARY_CRON_SCHEDULE || '*/5 * * * *',
    timezone: timezone || 'Europe/Kyiv',
    label: 'LASKA Product Dictionary Cron',
    run: () => importProducts({ automated: true, startedAt }),
  });
};
