import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import plugin, { rule } from '../src/index.mjs';

const root = resolve(import.meta.dirname, '..');
const pluginPath = join(root, 'src/index.mjs');
const oxlintBin =
  process.env.OXLINT_BIN ??
  (existsSync(join(root, 'node_modules/.bin/oxlint'))
    ? join(root, 'node_modules/.bin/oxlint')
    : 'oxlint');

const PLUGIN_NAME = 'oxlint-no-select-max-then-insert';
const RULE_NAME = 'no-select-max-then-insert';
const DIAGNOSTIC_CODE = `${PLUGIN_NAME}(${RULE_NAME})`;

function lint(code, filename = 'fixture.ts') {
  const dir = mkdtempSync(join(tmpdir(), `${PLUGIN_NAME}-`));
  try {
    const configPath = join(dir, '.oxlintrc.json');
    const filePath = join(dir, filename);
    writeFileSync(
      configPath,
      JSON.stringify({
        categories: { correctness: 'off' },
        jsPlugins: [pluginPath],
        rules: {
          [`${PLUGIN_NAME}/${RULE_NAME}`]: 'error',
        },
      }),
    );
    writeFileSync(filePath, code);
    const result = spawnSync(oxlintBin, ['-c', configPath, '-f', 'json', filePath], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.ok(
      result.status === 0 || result.status === 1,
      `Unexpected exit code ${result.status}: ${result.stderr || result.stdout}`,
    );
    const parsed = JSON.parse(result.stdout);
    return parsed.diagnostics.filter((d) => d.code === DIAGNOSTIC_CODE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('exports plugin metadata and standalone rule', () => {
  assert.equal(plugin.meta.name, PLUGIN_NAME);
  assert.equal(plugin.rules[RULE_NAME], rule);
  assert.equal(typeof rule.create, 'function');
});

test('flags SELECT MAX + 1 bound into a separate INSERT on the same table and column', () => {
  const failingCases = [
    [
      'COALESCE(MAX(seq), 0) + 1 read via .first() with optional chaining and ?? fallback',
      "async function add(db, id) { const row = await db.prepare('select coalesce(max(seq),0) + 1 as n from records where id=?').bind(id).first(); await db.prepare('insert into records (id,seq) values (?,?)').bind(id, row?.n ?? 1).run(); }",
    ],
    [
      'scalar .first(col) with interleaved SQL literals in VALUES',
      "async function add(db) { const n = await db.prepare('SELECT MAX(sequence)+1 AS next FROM tasks').first('next'); await db.prepare(\"INSERT INTO tasks (kind,sequence,code) VALUES ('a', ?, 0)\").bind(n).run(); }",
    ],
    [
      'IFNULL(MAX(...), 0) + 1 with INSERT OR IGNORE and aliased DB',
      "async function add(env, groupId) { const conn = env.DB; const row = await conn.prepare('SELECT IFNULL(MAX(position), 0) + 1 pos FROM items WHERE group_id = ?').bind(groupId).first(); await env.DB.prepare('INSERT OR IGNORE INTO items (group_id, position) VALUES (?, ?)').bind(groupId, row.pos).run(); }",
    ],
    [
      'prepared SQL stored in const bindings',
      'async function add(db) { const readSql = `SELECT COALESCE(MAX(version), 0) + 1 AS v FROM docs`; const writeSql = `INSERT INTO docs (id, version) VALUES (?, ?)`; const next = await db.prepare(readSql).first("v"); await db.prepare(writeSql).bind("d1", next).run(); }',
    ],
    [
      'unicode-escaped method name still detected',
      String.raw`async function add(db) { const n = await db['pr\u0065pare']('SELECT MAX(seq)+1 AS next FROM records').first('next'); await db.prepare('INSERT INTO records (seq) VALUES (?)').bind(n).run(); }`,
    ],
  ];

  for (const [label, code] of failingCases) {
    const diagnostics = lint(code);
    assert.equal(diagnostics.length, 1, `Expected 1 diagnostic for: ${label}`);
    assert.match(diagnostics[0].message, /Concurrent writers can allocate the same MAX \+ 1/u);
  }
});

test('allows atomic subqueries and unrelated databases, tables, or columns', () => {
  const allocate =
    "const row = await db.prepare('select coalesce(max(seq),0) + 1 as n from records where id=?').bind(id).first();";
  const insert = ".prepare('insert into records (id,seq) values (?,?)').bind(id, row?.n ?? 1)";

  const passingCases = [
    [
      'computing MAX + 1 atomically inside the INSERT statement',
      "async function add(db, id) { await db.prepare('insert into records (id,seq) values (?,(select coalesce(max(seq),0)+1 from records where id=?))').bind(id, id).run(); }",
    ],
    [
      'writing to a different database handle',
      `async function add(db, other, id) { ${allocate} await other${insert}.run(); }`,
    ],
    [
      'writing to a different table',
      `async function add(db, id) { ${allocate} await db${insert.replace('records', 'events')}.run(); }`,
    ],
    [
      'binding a different property from the returned row',
      `async function add(db, id) { ${allocate} await db${insert.replace('row?.n', 'row?.other')}.run(); }`,
    ],
    [
      'binding the allocated value into a different column',
      `async function add(db, id) { ${allocate} await db.prepare('insert into records (id,other_seq) values (?,?)').bind(id, row?.n ?? 1).run(); }`,
    ],
    [
      'using a database-generated key without SELECT MAX',
      "async function add(db, id) { await db.prepare('insert into records (id) values (?)').bind(id).run(); }",
    ],
  ];

  for (const [label, code] of passingCases) {
    const diagnostics = lint(code);
    assert.deepEqual(diagnostics, [], `Expected 0 diagnostics for: ${label}`);
  }
});
