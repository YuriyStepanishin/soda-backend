import test from 'node:test';
import assert from 'node:assert/strict';
import { priceDate, weeklyRows } from '../src/services/laskaWeeklyPrice.js';

const row = name => ({ 0: '00000ВС', 4: name + ', кг', 13: 250, 14: 280 });
const ref = { source_row: 1, name: 'Риба', base_price: '280.00' };
test('use workbook date, not upload date', () => {
  assert.equal(priceDate('Прайс-лист на 16 декабря 2026 г.'), '2026-12-16');
  assert.equal(priceDate('21 грудня 2026'), '2026-12-21');
  assert.equal(priceDate('21.12.2026'), '2026-12-21');
});
test('weekly only, preserve existing rows on replay', () => {
  const sheet = ['Риба',' ЦІНА ТИЖНЯ Краб 2кг','Акція  тижня Хек','Акція 3+1',
    'Акція тижня 3ящ+1ящ','Акція','Ціна тижня 5+1'].map(row);
  const rows = weeklyRows(sheet,[ref]);
  assert.deepEqual(rows.map(x => x.source_row), [2,3]);
  assert.equal(rows[0].article, '00000ВС');
  assert.deepEqual(weeklyRows(sheet,[ref,...rows]), []);
});
test('avoid mismatched prices and crossing category headers', () => {
  const deal = row('Акція тижня Хек');
  assert.throws(() => weeklyRows([row('Інше'),deal],[ref]), /differs/);
  assert.throws(() => weeklyRows([row('Риба'),[],deal],[ref]), /category/);
  assert.equal(weeklyRows([deal,row('Риба')],[{...ref,source_row:2}])[0].anchor,2);
});
