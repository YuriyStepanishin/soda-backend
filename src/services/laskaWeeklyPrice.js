// Supplement the published snapshot only. Ordinary promotions stay excluded.
const weekly = /(?:^|[^\p{L}\d])(?:ціна|акція)\s+тижня(?![\p{L}\d])/iu;
const bundle = /\d+\s*(?:ящ|шт|уп|кг)?\.?\s*\+\s*\d+/iu;
const clean = value => String(value ?? '').trim().replace(/\s+/g, ' ');
const months = ['січня января','лютого февраля','березня марта','квітня апреля',
  'травня мая','червня июня','липня июля','серпня августа','вересня сентября',
  'жовтня октября','листопада ноября','грудня декабря'];

export function priceDate(title) {
  const m = clean(title).toLowerCase().match(/(\d{1,2})[ .\/-]+([а-яіїє]+|\d{1,2})[ .\/-]+(20\d\d)/u);
  if (!m) return null;
  const month = Number(m[2]) || months.findIndex(names => names.split(' ').includes(m[2])) + 1;
  return [m[3], String(month).padStart(2,'0'), m[1].padStart(2,'0')].join('-');
}

function product(row) {
  const match = clean(row?.[4]).match(/^(.+?),\s*(шт|кг)$/iu);
  if (!match) return null;
  return { name: match[1].trim(), unit: match[2].toLowerCase() };
}

export function weeklyRows(sheet, snapshot) {
  const known = new Map(snapshot.map(item => [item.source_row, item]));
  const result = [];
  for (const [index, row] of sheet.entries()) {
    const item = product(row);
    if (!item || !weekly.test(item.name) || bundle.test(item.name) ||
        /^я{3}/iu.test(item.name) || known.has(index + 1)) continue;
    if (!Number.isFinite(row[14]) || row[14] <= 0.01 ||
        !Number.isFinite(row[13]) || row[13] < 0) throw Error('Invalid weekly prices at row ' + (index + 1));
    // Do not cross a group header when resolving the category.
    let anchor;
    for (const direction of [-1, 1]) {
      for (let i = index + direction; product(sheet[i]); i += direction) {
        const ref = known.get(i + 1);
        if (!ref) continue;
        if (clean(ref.name) !== product(sheet[i]).name || Number(ref.base_price) !== sheet[i][14]) {
          throw Error('Price workbook differs from snapshot at row ' + (i + 1));
        }
        anchor = i + 1;
        break;
      }
      if (anchor) break;
    }
    if (!anchor) throw Error('Missing category at row ' + (index + 1));
    result.push({ ...item, source_row: index + 1, article: clean(row[0]), anchor,
      purchase_price: row[13], base_price: row[14] });
  }
  return result;
}

const latest = `SELECT price_date::text AS day, published_at::text AS stamp
  FROM public.laska_price_versions WHERE published_at IS NOT NULL ORDER BY price_date DESC LIMIT 1`;
let checked;
let checkedAt = 0;
export async function syncWeeklyPrice() {
  const { getPool } = await import('../db/index.js');
  const pool = getPool('laska');
  const { rows: [version] } = await pool.query(latest);
  if (!version) return { status: 'no published price' };
  const key = version.day + '/' + version.stamp;
  if (checked === key && Date.now() - checkedAt < 3600000) return { status: 'already checked' };
  const { drive } = await import('../config/googleDrive.js');
  const folder = process.env.LASKA_DICTIONARIES_FOLDER_ID;
  const { data } = await drive.files.list({
    q: `'${folder}' in parents and trashed=false and name contains 'прайс'`,
    fields: 'files(id,name,size)', orderBy: 'modifiedTime desc', pageSize: 50,
    supportsAllDrives: true, includeItemsFromAllDrives: true,
  });
  const { default: XLSX } = await import('xlsx');
  for (const file of data.files.filter(f => /\.xlsx?$/i.test(f.name)).slice(0,3)) {
    if (!Number(file.size) || Number(file.size) > 12000000) continue;
    const response = await drive.files.get({ fileId: file.id, alt: 'media', supportsAllDrives: true },
      { responseType: 'arraybuffer', timeout: 30000 });
    const book = XLSX.read(Buffer.from(response.data), { type: 'buffer', sheets: 0 });
    const sheet = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]],
      { header: 1, range: 0, blankrows: true, raw: true });
    if (priceDate(sheet[0]?.[0]) !== version.day) continue;
    if (!/номенклатура/i.test(sheet[2]?.[4]) || !/закуп/i.test(sheet[2]?.[13]) ||
        !/достав/i.test(sheet[2]?.[14])) throw Error('Unknown price layout');
    const { rows } = await pool.query(
      'SELECT source_row,name,base_price FROM public.laska_price_items WHERE price_date=$1', [version.day]);
    const missing = weeklyRows(sheet, rows);
    const inserted = await pool.query(`WITH current_price AS (${latest})
      INSERT INTO public.laska_price_items
        (price_date, source_row, article, name, unit, section_path, purchase_price, base_price)
      SELECT a.price_date, m.source_row, m.article, m.name, m.unit, a.section_path, m.purchase_price, m.base_price
      FROM jsonb_to_recordset($1::jsonb) m(source_row int, article text, name text, unit text,
        anchor int, purchase_price numeric, base_price numeric)
      JOIN public.laska_price_items a ON a.source_row=m.anchor AND a.price_date=$2::date
      JOIN current_price v ON v.day=a.price_date::text AND v.stamp=$3
      ON CONFLICT (price_date,source_row) DO NOTHING`, [JSON.stringify(missing),version.day,version.stamp]);
    if (inserted.rowCount === missing.length) {
      checked = key;
      checkedAt = Date.now();
    }
    return { day: version.day, added: inserted.rowCount };
  }
  return { status: 'matching price workbook not found', day: version.day };
}
