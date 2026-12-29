// Durable change manifest. A missing revision (legacy import/dictionary update)
// is deliberately treated as unknown, never as an unchanged snapshot.
export async function recordLaskaHistoryRevision(client, revision, changes) {
  await client.query(`CREATE TABLE IF NOT EXISTS public.soda_history_changes (
    revision bigint PRIMARY KEY, changes jsonb NOT NULL
  )`);
  await client.query('INSERT INTO public.soda_history_changes (revision, changes) VALUES ($1, $2::jsonb)',
    [revision, JSON.stringify(changes)]);
}

export async function getLaskaHistoryChanges(client, from, to, dateFrom, dateTo, allowedCodes) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from || to - from > 1000) return { complete: false };
  if (from === to) return { complete: true, codes: [] };
  const exists = await client.query("SELECT to_regclass('public.soda_history_changes') AS table_name");
  if (!exists.rows[0]?.table_name) return { complete: false };
  const result = await client.query('SELECT revision, changes FROM public.soda_history_changes WHERE revision > $1 AND revision <= $2 ORDER BY revision', [from, to]);
  if (result.rows.length !== to - from) return { complete: false };
  const allowed = new Set(allowedCodes.map(String));
  const codes = new Set();
  for (const [index, row] of result.rows.entries()) {
    if (Number(row.revision) !== from + index + 1 || !Array.isArray(row.changes)) return { complete: false };
    for (const change of row.changes) {
      if (!change || !/^\d{4}-\d{2}-\d{2}$/.test(change.date) || !Array.isArray(change.codes)) return { complete: false };
      if (change.date < dateFrom || change.date > dateTo) continue;
      for (const code of change.codes) if (allowed.has(String(code))) codes.add(String(code));
    }
  }
  return { complete: true, codes: [...codes] };
}
