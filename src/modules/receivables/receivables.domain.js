export const cleanText = value => String(value ?? '').replace(/[\s\u00a0]+/g, ' ').trim();
export const textKey = value => cleanText(value).toLocaleLowerCase('uk-UA');

export function money(value) {
  const normalized = typeof value === 'number' ? value : Number(cleanText(value).replace(/\s/g, '').replace(',', '.'));
  if (value === null || value === undefined || cleanText(value) === '' || !Number.isFinite(normalized)) throw new Error('Некоректна сума');
  return Math.round(normalized * 100);
}

export function documentDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  const match = cleanText(value).match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  if (!match) throw new Error('Некоректна дата накладної');
  const date = `${match[3]}-${match[2]}-${match[1]}`;
  if (new Date(date).toISOString().slice(0, 10) !== date) throw new Error('Некоректна дата накладної');
  return date;
}

export const routeKey = value => {
  const match = cleanText(value).match(/^ПТТ[\s-]*0*(\d+)(?:\D|$)/i);
  return match ? `ПТТ-${Number(match[1])}` : textKey(value).replace(/\s*@.*$/, '');
};

export function statusFor(days, balance, network) {
  if (balance < 0) return 'prepayment';
  if (balance <= 0 || network) return 'current';
  return days >= 21 ? 'penalty' : days >= 14 ? 'overdue' : 'current';
}

const legacyColumns = { agent: 3, date: 5, days: 8, overdue: 9, number: 10, amount: 11, balance: 12 };
const invoiceHeaders = {
  agent: 'менеджер', date: 'дата', days: 'отгружено дней', overdue: 'просрочка',
  number: 'номер', amount: 'сумма документа',
};
const unassignedRoute = 'ПТТ не визначено';
const isRouteHeading = text => /^ПТТ[ -]/i.test(text);

// The older export groups invoices by route and store. The new one has a code
// on the invoice row and may omit the route grouping.
export async function parseReceivables(source) {
  const documents = [];
  let route = '', store = '', totalCents = null;
  let codeColumn = -1, storeCode = null;
  let columns = legacyColumns, hasInvoiceCodes = false, firstDataRow = 13;
  let hasRegionHeader = false;
  const headings = [];
  for await (const { row, rowNumber, outlineLevel } of source) {
    const text = cleanText(row[0]);
    if (rowNumber < firstDataRow) {
      const headers = row.map(textKey);
      if (/^партнер\.б[иі]знес-рег[иі]он$/.test(headers[0])) hasRegionHeader = true;
      const invoiceCode = headers.indexOf('партнер.код');
      if (headers[0] === 'объект расчетов' && invoiceCode >= 0) {
        columns = { ...columns };
        for (const [field, label] of Object.entries(invoiceHeaders)) {
          const index = headers.indexOf(label);
          if (index < 0) throw new Error(`У шапці дебіторки відсутнє поле «${label}»`);
          columns[field] = index;
        }
        codeColumn = invoiceCode;
        hasInvoiceCodes = true;
        firstDataRow = rowNumber + 1;
        continue;
      }
      const balance = headers.indexOf('сальдо долга (конечное)');
      if (balance >= 0) columns = { ...columns, balance };
      const legacyCode = headers.findIndex((label, i) => i >= 13 && label === 'код тт');
      if (legacyCode >= 0) codeColumn = legacyCode;
    }
    if (/^Управлінська організація$/i.test(text) && row[columns.balance] != null) {
      totalCents = money(row[columns.balance]);
      continue;
    }
    if (rowNumber < firstDataRow || !text) continue;
    const isInvoice = /^(Реализация товаров и услуг|Возврат товаров от клиента)/i.test(text);
    if (hasInvoiceCodes && hasRegionHeader && outlineLevel > 0) {
      headings.length = outlineLevel;
      if (!isInvoice) {
        if (!row[columns.date] && !row[columns.number]) headings[outlineLevel] = text;
        continue;
      }
      store = headings[outlineLevel - 1] || '';
      // Non-ПТТ subgroups (such as retail chains) belong to their parent route.
      route = headings.slice(1, -1).findLast(heading => heading && isRouteHeading(heading)) || headings[1] || '';
      storeCode = null;
      if (outlineLevel < 3 || !headings[1] || !store) throw new Error(`Рядок ${rowNumber}: відсутня група ПТТ або ТТ`);
    } else if (isRouteHeading(text)) {
      route = text; store = ''; storeCode = null;
      continue;
    }
    if (isInvoice) {
      try {
        if ((!route && !hasInvoiceCodes) || !store || !cleanText(row[columns.number])) throw new Error('Відсутні ПТТ, ТТ або номер');
        const days = Number(row[columns.days]);
        // 1C leaves a zero-day invoice's cell blank.
        if (!Number.isInteger(days) || days < 0) throw new Error('Некоректний вік накладної');
        documents.push({ sourceRow: rowNumber, route: route || null, store, storeCode: cleanText(row[codeColumn]) || storeCode,
          documentDate: documentDate(row[columns.date]), sourceAgent: cleanText(row[columns.agent]), days,
          sourceOverdue: row[columns.overdue] == null ? null : Number(row[columns.overdue]),
          number: cleanText(row[columns.number]), amountCents: row[columns.amount] == null ? null : money(row[columns.amount]),
          // This 1C layout can omit a settled invoice's zero balance.
          balanceCents: hasInvoiceCodes && row[columns.balance] == null ? 0 : money(row[columns.balance]),
          type: /^Возврат/i.test(text) ? 'return' : 'sale' });
      } catch (error) { throw new Error(`Рядок ${rowNumber}: ${error.message}`); }
    } else if ((route || hasInvoiceCodes) && !row[columns.date] && !row[columns.number] &&
        !/Управлінська організація|Партнер\.Б[иі]знес-рег[иі]он|^Итого|^Разом|^Всього/i.test(text)) {
      store = text;
      storeCode = hasInvoiceCodes ? null : cleanText(row[codeColumn]) || null;
    }
  }
  if (!documents.length) throw new Error('Файл не містить накладних. Попередня дебіторка збережена.');
  // Partner-level adjustments and other document types can make the 1C grand
  // total differ from the macro's sale/return total. Preserve the discrepancy.
  return { documents, controlBalanceCents: totalCents };
}

// A route can occur in several branches. Never assign it using its number alone.
// An export manager must corroborate a current dictionary route. This also keeps
// older invoices with a former employee on the current route owner's account.
export function assignOwners(documents, agents) {
  const byName = new Map(agents.map(agent => [textKey(agent.ta), agent]));
  const routes = new Map();
  for (const row of documents) {
    if (!row.route) continue;
    if (!routes.has(row.route)) routes.set(row.route, new Map());
    const votes = routes.get(row.route);
    votes.set(textKey(row.sourceAgent), (votes.get(textKey(row.sourceAgent)) || 0) + 1);
  }
  const owners = new Map();
  for (const [route, votes] of routes) {
    const corroborated = agents.filter(agent => agent.route && routeKey(agent.route) === routeKey(route) && votes.has(textKey(agent.ta)));
    if (corroborated.length === 1) { owners.set(route, corroborated[0]); continue; }
    const [name, count] = [...votes].sort((a, b) => b[1] - a[1])[0];
    const total = [...votes.values()].reduce((a, b) => a + b, 0);
    const agent = byName.get(name);
    if (count > total / 2 && agent && (!agent.route || routeKey(agent.route) === routeKey(route))) owners.set(route, agent);
  }
  return documents.map(row => ({ ...row, agent: owners.get(row.route)?.ta || null, department: owners.get(row.route)?.department || null }));
}

export function assignRoutesByStore(documents, previous, directory) {
  const routeByCode = new Map();
  const previousByCode = new Map();
  const previousByName = new Map();
  const ownersByRoute = new Map();
  const add = (index, key, row) => {
    if (!key) return;
    if (!index.has(key)) index.set(key, new Map());
    index.get(key).set(JSON.stringify([textKey(row.route), row.agent, row.department]), row);
  };
  const unique = (index, key) => {
    const matches = index.get(key);
    return matches?.size === 1 ? matches.values().next().value : undefined;
  };
  for (const row of previous) {
    if (!row.agent || row.route === unassignedRoute) continue;
    add(previousByCode, row.store_code, row);
    if (!row.store_code) add(previousByName, textKey(row.store_name), row);
    add(ownersByRoute, textKey(row.route), row);
  }
  for (const row of directory) {
    const owner = unique(ownersByRoute, textKey(row.route));
    add(routeByCode, row.store_code, owner ?? row);
  }

  return documents.map(row => {
    if (row.route) return row;
    const match = unique(previousByCode, row.storeCode) ??
      unique(routeByCode, row.storeCode) ?? unique(previousByName, textKey(row.store));
    return { ...row, route: match?.route ?? unassignedRoute, agent: match?.agent ?? null, department: match?.department ?? null };
  });
}

export function requireReceivablesAccess(req, res, next) {
  const user = req.user;
  const tenant = req.headers['x-tenant-id'] || (user?.role !== 'admin' ? user?.tenant : null);
  if (tenant !== 'laska' || (user?.role !== 'admin' && user?.tenant !== 'laska') ||
      !['admin', 'manager', 'supervisor', 'agent'].includes(user?.role)) {
    return res.status(403).json({ message: 'Дебіторка доступна лише користувачам Ласки' });
  }
  next();
}

export function buildScope(user) {
  if (user.role === 'agent') return { sql: 'agent = $1', params: [user.representative || ''] };
  if (user.role === 'supervisor') {
    const departments = Array.isArray(user.departments) && user.departments.length
      ? user.departments : (user.department ? [user.department] : []);
    return { sql: 'department = ANY($1::text[])', params: [departments] };
  }
  if (['admin', 'manager'].includes(user.role)) return { sql: 'TRUE', params: [] };
  return { sql: 'FALSE', params: [] };
}
