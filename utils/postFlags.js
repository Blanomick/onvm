// Publications épinglées / archivées, collections d'enregistrements, vues et
// réglages de partage. Les tables sont créées au besoin.
const db = require('../db');

let ready = null;
function ensureFlags() {
  if (!ready) {
    ready = (async () => {
      const make = async (name, build) => {
        if (!(await db.schema.hasTable(name))) await db.schema.createTable(name, build);
      };
      await make('post_flags', (t) => {
        t.integer('publication_id').primary();
        t.integer('user_id').notNullable().index();
        t.timestamp('pinned_at', { useTz: true }).nullable();
        t.timestamp('archived_at', { useTz: true }).nullable();
      });
      await make('post_views', (t) => {
        t.integer('publication_id').notNullable();
        t.integer('user_id').notNullable();
        t.date('day').notNullable();
        t.primary(['publication_id', 'user_id', 'day']);
      });
      await make('save_collections', (t) => {
        t.increments('id');
        t.integer('user_id').notNullable().index();
        t.string('name', 40).notNullable();
        t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
      });
      await make('save_collection_items', (t) => {
        t.integer('collection_id').notNullable();
        t.integer('publication_id').notNullable();
        t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
        t.primary(['collection_id', 'publication_id']);
      });
      await make('share_prefs', (t) => {
        t.integer('user_id').primary();
        t.boolean('status').notNullable().defaultTo(true);
        t.boolean('gallery').notNullable().defaultTo(true);
      });
      // Date des nouveaux j'aime et abonnements (les anciens restent sans date)
      for (const table of ['likes', 'follows']) {
        if (!(await db.schema.hasColumn(table, 'created_at'))) {
          await db.raw(`ALTER TABLE ${table} ADD COLUMN created_at TIMESTAMPTZ`);
          await db.raw(`ALTER TABLE ${table} ALTER COLUMN created_at SET DEFAULT NOW()`);
        }
      }
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

let cache = { at: 0, ids: [] };
async function archivedIds() {
  if (Date.now() - cache.at < 60 * 1000) return cache.ids;
  try {
    await ensureFlags();
    const ids = (await db('post_flags').whereNotNull('archived_at').pluck('publication_id')).map(Number);
    cache = { at: Date.now(), ids };
  } catch (error) {
    console.warn('[ARCHIVES]', error.message);
    cache = { at: Date.now() - 50 * 1000, ids: cache.ids };
  }
  return cache.ids;
}
const forgetArchived = () => { cache.at = 0; };

async function sharePrefs(userId) {
  try {
    await ensureFlags();
    const row = await db('share_prefs').where({ user_id: userId }).first();
    return { status: row ? row.status !== false : true, gallery: row ? row.gallery !== false : true };
  } catch {
    return { status: true, gallery: true };
  }
}

module.exports = { ensureFlags, archivedIds, forgetArchived, sharePrefs };
