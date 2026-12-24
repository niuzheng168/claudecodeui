import assert from 'node:assert/strict';
import test from 'node:test';

import Database from 'better-sqlite3';

import { INIT_SCHEMA_SQL } from '@/modules/database/schema.js';
import { runMigrations } from '@/modules/database/migrations.js';

const PROVIDER_CHECK = "'claude', 'cursor', 'codex', 'opencode', 'antigravity', 'copilot'";

/** A database made by a version that knew only these providers. */
function createOldDatabase(providers: string[]): Database.Database {
  assert.ok(INIT_SCHEMA_SQL.includes(PROVIDER_CHECK), 'the current schema no longer lists the providers this test takes away');
  const database = new Database(':memory:');
  database.exec(INIT_SCHEMA_SQL.replace(PROVIDER_CHECK, providers.map((provider) => `'${provider}'`).join(', ')));
  return database;
}

const insertModel = (database: Database.Database, provider: string) => database.prepare(`
  INSERT INTO provider_models (provider, model_id, model_name) VALUES (?, 'custom-model', 'Custom')
`).run(provider);

test('upgrading the model library preserves old IDs/effort and allows Google and Copilot models idempotently', () => {
  const versions = [
    { known: ['claude', 'cursor', 'codex', 'opencode'], unknown: ['antigravity', 'copilot'] },
    { known: ['claude', 'cursor', 'codex', 'opencode', 'antigravity'], unknown: ['copilot'] },
  ];
  for (const { known, unknown } of versions) {
    const database = createOldDatabase(known);
    try {
      for (const provider of unknown) assert.throws(() => insertModel(database, provider), /CHECK constraint failed/);
      database.prepare(`
        INSERT INTO provider_models (id, provider, model_id, model_name, sort_order, effort_values, effort_default)
        VALUES (42, 'codex', 'existing-model', 'Existing', 7, '["low","high"]', 'high')
      `).run();
      for (const provider of known) insertModel(database, provider);
      const before = database.prepare('SELECT * FROM provider_models ORDER BY id').all();
      assert.equal(before.length, known.length + 1);
      runMigrations(database);
      runMigrations(database);
      assert.deepEqual(database.prepare('SELECT * FROM provider_models ORDER BY id').all(), before);
      for (const provider of unknown) {
        assert.ok(Number(insertModel(database, provider).lastInsertRowid) > 42 + known.length, 'an ID is never given out twice');
      }
      assert.throws(() => insertModel(database, 'not-a-provider'), /CHECK constraint failed/);
      assert.ok(database.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_provider_models_provider_order'").get());
      assert.deepEqual(database.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'provider_models_before_%'").all(), []);
    } finally { database.close(); }
  }
});
