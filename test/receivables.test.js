import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReceivables, assignOwners, assignRoutesByStore, statusFor, buildScope, requireReceivablesAccess, money } from '../src/modules/receivables/receivables.domain.js';
const document = (overrides = {}) => {
  const row = ['Реализация товаров и услуг X',null,null,'Агент',null,'23.10.2026 9:00:00',null,null,14,null,'X',100,50];
  for (const [column, value] of Object.entries(overrides)) row[Number(column)] = value;
  return { row, rowNumber: 15 };
};
const rows = (last = document()) => [{row:['Управлінська організація',null,null,null,null,null,null,null,null,null,null,null,50],rowNumber:12},
  {row:['ПТТ 04 @А0016'],rowNumber:13},{row:['Тестова ТТ'],rowNumber:14},last];
test('macro thresholds, networks and negative balances', () => {
  assert.equal(statusFor(13,50,false),'current');
  assert.equal(statusFor(14,50,false),'overdue');
  assert.equal(statusFor(20,50,false),'overdue');
  assert.equal(statusFor(21,50,false),'penalty');
  assert.equal(statusFor(99,50,true),'current');
  assert.equal(statusFor(99,-50,true),'prepayment');
  assert.equal(statusFor(99,0,false),'current');
  assert.equal(money('1 234,56'),123456);
});
test('1C hierarchy, returns, zero-day blank, missing amount and controls', async () => {
  const {documents,controlBalanceCents} = await parseReceivables(rows(document({0:'Возврат товаров от клиента X',8:null,11:null,12:-50})));
  assert.equal(controlBalanceCents,5000);
  assert.deepEqual(documents.map(({route,store,days,type,amountCents,balanceCents}) => ({route,store,days,type,amountCents,balanceCents})),
    [{route:'ПТТ 04 @А0016',store:'Тестова ТТ',days:0,type:'return',amountCents:null,balanceCents:-5000}]);
});
test('invalid or empty exports fail before replacement', async () => {
  await assert.rejects(parseReceivables([]),/не містить/);
  await assert.rejects(parseReceivables(rows(document({12:'bad'}))),/сума/);
  await assert.rejects(parseReceivables(rows(document({5:'31.02.2026'}))),/дата/);
});
test('1C invoice codes use the new header positions and retain leading zeros without route headings', async () => {
  const headers = ['Объект расчетов', null, null, 'Партнер.Код', null, 'Менеджер', null, 'Дата',
    'Отгружено дней', 'Просрочка', 'Номер', 'Сумма документа'];
  const documentRow = ['Реализация товаров и услуг X', null, null, '000000Ц1234', null, 'Агент', null,
    '11.12.2026 9:00:00', null, null, 'X', 50, null];
  const input = [
    { rowNumber: 10, row: headers },
    { rowNumber: 11, row: ['Управлінська організація', ...Array(11).fill(null), 0] },
    { rowNumber: 13, row: ['Тестова ТТ', null, null, 'Угода'] },
    { rowNumber: 14, row: documentRow },
  ];
  const { documents: [invoice], controlBalanceCents } = await parseReceivables(input);
  assert.equal(controlBalanceCents, 0);
  assert.deepEqual(invoice, {
    sourceRow: 14, route: null, store: 'Тестова ТТ', storeCode: '000000Ц1234', documentDate: '2026-12-11',
    sourceAgent: 'Агент', days: 0, sourceOverdue: null, number: 'X', amountCents: 5000, balanceCents: 0, type: 'sale',
  });
});
test('route matching keeps existing ownership by store code and leaves ambiguous stores unassigned', () => {
  const previous = [{ store_code: '001', route: 'ПТТ 01', agent: 'Агент 1', department: 'Місто' }];
  const directory = [
    { store_code: '002', route: 'ПТТ 01', agent: 'Колишній менеджер', department: 'Місто' },
    { store_code: '003', route: 'ПТТ 01', agent: 'Агент 1', department: 'Місто' },
    { store_code: '003', route: 'ПТТ 02', agent: 'Агент 2', department: 'Область' },
  ];
  const docs = ['001', '002', '003'].map(storeCode => ({ storeCode, store: 'ТТ', route: null }));
  assert.deepEqual(assignRoutesByStore(docs, previous, directory).map(row => [row.route, row.agent, row.department]), [
    ['ПТТ 01', 'Агент 1', 'Місто'], ['ПТТ 01', 'Агент 1', 'Місто'], ['ПТТ не визначено', null, null],
  ]);
});
test('1C outline keeps nested ПТТ branches and uses the immediate partner for each invoice', async () => {
  const headers = ['Объект расчетов', null, null, 'Партнер.Код', 'Менеджер', null, null, 'Дата',
    'Отгружено дней', 'Просрочка', 'Номер', 'Сумма документа'];
  const details = ['Реализация товаров и услуг', null, null, '00-00000337', 'Менеджер', null, null,
    '11.12.2026', null, null, 'X', 50, 50];
  const rows = [
    { rowNumber: 9, row: ['Партнер.Бизнес-регион'] },
    { rowNumber: 11, row: headers },
    { rowNumber: 12, row: ['Управлінська організація', ...Array(11).fill(null), 150] },
    { rowNumber: 13, outlineLevel: 1, row: ['ПТТ 12 (Бар) @А8440'] },
    { rowNumber: 14, outlineLevel: 2, row: ['ПТТ-12 (Бар, Шаргород) @Ц2025'] },
    { rowNumber: 15, outlineLevel: 3, row: ['Перша ТТ'] },
    { rowNumber: 16, outlineLevel: 4, row: details },
    { rowNumber: 17, outlineLevel: 2, row: ['Назва мережі'] },
    { rowNumber: 18, outlineLevel: 3, row: ['Друга ТТ'] },
    { rowNumber: 19, outlineLevel: 4, row: details },
    { rowNumber: 20, outlineLevel: 2, row: ['Третя ТТ'] },
    { rowNumber: 21, outlineLevel: 3, row: details },
  ];
  const { documents } = await parseReceivables(rows);
  assert.deepEqual(documents.map(({ route, store, sourceAgent, storeCode }) => [route, store, sourceAgent, storeCode]), [
    ['ПТТ-12 (Бар, Шаргород) @Ц2025', 'Перша ТТ', 'Менеджер', '00-00000337'],
    ['ПТТ 12 (Бар) @А8440', 'Друга ТТ', 'Менеджер', '00-00000337'],
    ['ПТТ 12 (Бар) @А8440', 'Третя ТТ', 'Менеджер', '00-00000337'],
  ]);
});
test('owners require dictionary match and route majority; duplicate route numbers never fan out', () => {
  const docs = [{route:'ПТТ 04 @А0016',sourceAgent:'Агент'}, {route:'ПТТ 04 @А0016',sourceAgent:'Агент'}, {route:'ПТТ 04 @А0016',sourceAgent:'Каса'}];
  const agents = [{ta:'Агент',department:'Область',route:'ПТТ-4'},{ta:'Інший',department:'Філія',route:'ПТТ-4'}];
  assert.ok(assignOwners(docs,agents).every(row => row.agent==='Агент' && row.department==='Область'));
  assert.equal(assignOwners([{route:'ПТТ 04',sourceAgent:'Невідомий'}],agents)[0].agent,null);
});
test('agents and supervisors cannot broaden database scope', () => {
  assert.deepEqual(buildScope({role:'agent',representative:'Агент'}),{sql:'agent = $1',params:['Агент']});
  assert.deepEqual(buildScope({role:'supervisor',departments:[]}),{sql:'department = ANY($1::text[])',params:[[]]});
  assert.deepEqual(buildScope({role:'supervisor',departments:[],department:'Область'}),{sql:'department = ANY($1::text[])',params:[['Область']]});
  assert.deepEqual(buildScope({role:'brand_manager',department:'Область'}),{sql:'FALSE',params:[]});
  for(const user of [{role:'agent',tenant:'olgatorg'},{role:'brand_manager',tenant:'laska'}]) {
    let code; let nextCalled=false;
    requireReceivablesAccess({user,headers:{'x-tenant-id':'laska'}},{status(value){code=value;return this;},json(){}},()=>{nextCalled=true;});
    assert.equal(code,403);assert.equal(nextCalled,false);
  }
});
