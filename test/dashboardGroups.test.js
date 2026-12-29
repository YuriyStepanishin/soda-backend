import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const source=fs.readFileSync(new URL('../src/routes/laskaPlanTargetsRoutes.js',import.meta.url),'utf8');
const dates=source.slice(source.indexOf('const kyivDay ='),source.indexOf('// Keep every territory'));
const category=source.slice(source.indexOf('const categorySql ='),source.indexOf('const outletSql ='));
const execution=source.slice(source.indexOf('const executionSql ='),source.indexOf("router.get('/dashboard'"));
const query=new Function(dates+category+execution+'return executionSql;')();
test('dashboard optionally calculates product dictionary groups from same monthly sales lines as turnover',()=>{
 assert.match(query(true),/FROM lines GROUP BY 1/);
 assert.match(query(true),/nullif\(trim\(group_name\),''\)/);
 assert.match(query(true),/DISTINCT ON \(product_code\)/);
 assert.match(query(true),/sum\(amount\)::float8 FROM lines\) AS turnover/);
 assert.doesNotMatch(query(false),/salesGroups/);
 assert.match(source,/const includeGroups = req.query.groups === '1'/);
 assert.match(source,/pool.query\(executionSql\(includeGroups\),\[name,code\]\)/);
});
