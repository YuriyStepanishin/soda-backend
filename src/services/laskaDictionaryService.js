import XLSX from 'xlsx';
import { salesResponseCache } from '../middleware/salesResponseCache.js';
import { getPool } from '../db/index.js';
import { drive } from '../config/googleDrive.js';
import { syncProductDictionary, withProductDictionaryTransaction } from './laskaProductDictionarySync.js';

const laskaPool = getPool('laska');

const DICTIONARY_FILES = {
  agents: 'Довідник ТА+ПТТ.xlsx',
  products: 'Довідник товарів.xlsx',
};

const downloadDictionary = async (fileName) => {
  const folderId = process.env.LASKA_DICTIONARIES_FOLDER_ID;

  if (!folderId) {
    throw new Error('LASKA_DICTIONARIES_FOLDER_ID is not configured');
  }

  const response = await drive.files.list({
    q: `'${folderId}' in parents and trashed=false`,
    fields: 'files(id,name)',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  const file = (response.data.files || []).find(
    (item) => item.name === fileName,
  );

  if (!file) {
    throw new Error(`Google Drive dictionary not found: ${fileName}`);
  }

  return downloadFile(file.id);
};

const downloadFile = async (id) => {
  const download = await drive.files.get(
    {
      fileId: id,
      alt: 'media',
      supportsAllDrives: true,
    },
    { responseType: 'stream' },
  );
  const chunks = [];

  for await (const chunk of download.data) {
    chunks.push(Buffer.from(chunk));
  }

  return Buffer.concat(chunks);
};

export const importAgents = async () => {
  const workbook = XLSX.read(
    await downloadDictionary(DICTIONARY_FILES.agents),
    {
      type: 'buffer',
    },
  );
  const sheet = workbook.Sheets[workbook.SheetNames[0]];

  const rows = XLSX.utils.sheet_to_json(sheet, {
    defval: '',
  });

  console.log(`[LASKA] ТА у файлі: ${rows.length}`);

  await laskaPool.query('TRUNCATE TABLE agents RESTART IDENTITY');

  for (const row of rows) {
    await laskaPool.query(
      `
      INSERT INTO agents (
        ta,
        department,
        route
      )
      VALUES ($1, $2, $3)
      ON CONFLICT (ta)
      DO UPDATE SET
        department = EXCLUDED.department,
        route = EXCLUDED.route
      `,
      [
        String(row['ТА'] ?? '').trim(),
        String(row['Відділ'] ?? '').trim() || null,
        String(row['Маршрут'] ?? '').trim() || null,
      ],
    );
  }

  console.log(`[LASKA] Довідник ТА імпортовано: ${rows.length}`);
  salesResponseCache.invalidate('laska');

  return rows.length;
};

const findProductFile = async () => {
  const folderId = process.env.LASKA_DICTIONARIES_FOLDER_ID;
  if (!folderId) throw new Error('LASKA_DICTIONARIES_FOLDER_ID is not configured');
  const { data } = await drive.files.list({
    q: `'${folderId}' in parents and name = '${DICTIONARY_FILES.products}' and trashed = false`,
    fields: 'files(id,modifiedTime,version)',
    orderBy: 'modifiedTime desc, createdTime desc',
    pageSize: 1,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  const [file] = data.files ?? [];
  if (!file?.id || !file.modifiedTime) throw new Error(`Google Drive dictionary not found: ${DICTIONARY_FILES.products}`);
  return file;
};

export function parseProductDictionary(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });

  const sheet = workbook.Sheets[workbook.SheetNames[0]];

  if (!sheet) {
    throw new Error('У файлі відсутній аркуш із товарами');
  }

  const rows = XLSX.utils.sheet_to_json(sheet, {
    defval: '',
    raw: false,
  });

  console.log(`[LASKA] Товарів у файлі: ${rows.length}`);

  if (rows.length === 0) {
    throw new Error('Довідник товарів порожній');
  }

  const requiredColumns = [
    'Товар',
    'Виробник',
    'ТМ',
    'Група',
    'Підгрупа',
    'Фасовка',
  ];

  const headers = Object.keys(rows[0]);

  for (const column of requiredColumns) {
    if (!headers.includes(column)) {
      throw new Error(`Відсутня колонка: ${column}`);
    }
  }

  const products = new Map();
  const hasEquipment = headers.includes('Обладнання');
  const codeColumn = ['Код товару', 'Код товара', 'Код'].find(column => headers.includes(column));
  const text = value => String(value ?? '').trim() || null;

  for (const [index, row] of rows.entries()) {
    const productName = String(row['Товар'] ?? '').trim();

    if (!productName) {
      throw new Error(`Порожня назва товару, рядок Excel: ${index + 2}`);
    }

    const values = {
      product_name: productName,
      product_code: text(codeColumn ? row[codeColumn] : null),
      manufacturer: text(row['Виробник']),
      tm: text(row['ТМ']),
      group_name: text(row['Група']),
      subgroup: text(row['Підгрупа']),
      packaging: text(row['Фасовка']),
      equipment: hasEquipment ? text(row['Обладнання']) : null,
    };
    const previous = products.get(productName);
    if (previous && JSON.stringify(previous) !== JSON.stringify(values)) {
      throw new Error(`Різні атрибути товару «${productName}», рядок Excel: ${index + 2}`);
    }
    products.set(productName, values);
  }

  return { rows: [...products.values()], hasEquipment };
}

let stateReady;
const ensureProductImportState = () => {
  stateReady ||= withProductDictionaryTransaction(laskaPool, client => client.query(`
    CREATE TABLE IF NOT EXISTS public.laska_product_dictionary_sync (
      id integer PRIMARY KEY CHECK (id = 1),
      file_id text NOT NULL,
      file_version text,
      modified_at timestamptz NOT NULL
    )`)).catch(error => {
    stateReady = undefined;
    throw error;
  });
  return stateReady;
};

const readState = async client => {
  const { rows } = await client.query(`
    SELECT file_id AS id, file_version AS version, modified_at AS "modifiedTime"
    FROM public.laska_product_dictionary_sync WHERE id = 1`);
  return rows[0];
};

const writeState = (client, file) => client.query(`
  INSERT INTO public.laska_product_dictionary_sync (id, file_id, file_version, modified_at)
  VALUES (1, $1, $2, $3)
  ON CONFLICT (id) DO UPDATE SET file_id = EXCLUDED.file_id,
    file_version = EXCLUDED.file_version, modified_at = EXCLUDED.modified_at
`, [file.id, file.version ?? null, file.modifiedTime]);

function compareFiles(file, previous) {
  if (file.id === previous.id && /^\d+$/.test(file.version ?? '') && /^\d+$/.test(previous.version ?? '')) {
    const current = BigInt(file.version);
    const saved = BigInt(previous.version);
    return current > saved ? 1 : current < saved ? -1 : 0;
  }
  return new Date(file.modifiedTime).getTime() - new Date(previous.modifiedTime).getTime();
}

const shouldSkip = (file, previous, automated) => {
  if (!previous) return false;
  const comparison = compareFiles(file, previous);
  return comparison < 0 || (automated && comparison === 0);
};

const upsertProducts = async (client, rows, hasEquipment) => {
  const json = JSON.stringify(rows);
  // A one-to-one code lets a renamed Excel row keep its dictionary ID.
  // Repeated codes still require the exact dictionary name.
  await client.query(`
    WITH source AS (
      SELECT product_name, product_code
      FROM jsonb_to_recordset($1::jsonb) AS incoming(product_name text, product_code text)
    ), incoming_codes AS (
      SELECT product_code, min(product_name) AS product_name
      FROM source WHERE product_code IS NOT NULL
      GROUP BY product_code HAVING count(*) = 1
    ), existing_codes AS (
      SELECT btrim(product_code) AS code, min(id) AS id
      FROM public.products WHERE nullif(btrim(product_code), '') IS NOT NULL
      GROUP BY 1 HAVING count(*) = 1
    )
    UPDATE public.products p SET product_name = incoming.product_name
    FROM incoming_codes incoming JOIN existing_codes existing ON existing.code = incoming.product_code
    WHERE p.id = existing.id AND p.product_name <> incoming.product_name
      AND NOT EXISTS (SELECT 1 FROM source WHERE source.product_name = p.product_name)
      AND NOT EXISTS (SELECT 1 FROM public.products other WHERE other.product_name = incoming.product_name)
  `, [json]);
  const { rows: products } = await client.query(`
    WITH source AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS incoming(
        product_name text, product_code text, manufacturer text, tm text, group_name text, subgroup text, packaging text, equipment text
      )
    )
    INSERT INTO public.products AS p (product_name, product_code, manufacturer, tm, group_name, subgroup, packaging, equipment)
    SELECT product_name, product_code, manufacturer, tm, group_name, subgroup, packaging, equipment FROM source
    ON CONFLICT (product_name) DO UPDATE SET
      product_code = COALESCE(EXCLUDED.product_code, p.product_code),
      manufacturer = EXCLUDED.manufacturer, tm = EXCLUDED.tm,
      group_name = EXCLUDED.group_name, subgroup = EXCLUDED.subgroup,
      packaging = EXCLUDED.packaging,
      equipment = CASE WHEN $2::boolean THEN EXCLUDED.equipment ELSE p.equipment END
    RETURNING id
  `, [json, hasEquipment]);
  return products.map(product => product.id);
};

export const importProducts = async ({ automated = false, startedAt = new Date() } = {}) => {
  const file = await findProductFile();
  await ensureProductImportState();
  const saved = await readState(laskaPool);
  if (automated && !saved && new Date(file.modifiedTime) < startedAt) {
    const baselineCreated = await withProductDictionaryTransaction(laskaPool, async client => {
      if (await readState(client)) return false;
      await writeState(client, file);
      return true;
    });
    // Start watching without treating a pre-existing Excel export as a new upload.
    if (baselineCreated) return { status: 'baseline', imported: 0 };
  }
  if (shouldSkip(file, saved, automated)) return { status: 'unchanged', imported: 0 };

  const { rows, hasEquipment } = parseProductDictionary(await downloadFile(file.id));
  const latest = await findProductFile();
  if (latest.id !== file.id || compareFiles(latest, file) !== 0) {
    return { status: 'changed', imported: 0 };
  }

  const result = await withProductDictionaryTransaction(laskaPool, async client => {
    if (shouldSkip(file, await readState(client), automated)) {
      return { status: 'unchanged', imported: 0 };
    }
    const ids = await upsertProducts(client, rows, hasEquipment);
    const synced = await syncProductDictionary(client, ids);
    await writeState(client, file);
    return { status: 'imported', imported: ids.length, ...synced };
  });
  if (result.status === 'imported') {
    salesResponseCache.invalidate('laska');
  }
  return result;
};
