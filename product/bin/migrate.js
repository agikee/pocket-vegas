import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { database } from '../src/db.js';
const directory = new URL('../db/migrations/', import.meta.url);
const pool = database('admin');
const db = await pool.connect();
try {
  await db.query('SELECT pg_advisory_lock(317881142)');
  await db.query('CREATE SCHEMA IF NOT EXISTS pv');
  await db.query('CREATE TABLE IF NOT EXISTS pv.migrations(name text PRIMARY KEY, hash text NOT NULL, applied_at timestamptz DEFAULT now())');
  for (const name of (await readdir(directory)).filter(n => /^\d{3}_[a-z_]+\.sql$/.test(n)).sort()) {
    const sql = await readFile(new URL(name,directory),'utf8');
    const hash = createHash('sha256').update(sql).digest('hex');
    const previous = (await db.query('SELECT hash FROM pv.migrations WHERE name=$1',[name])).rows[0];
    if (previous) {
      if (previous.hash !== hash) throw new Error('Applied migration changed: ' + name);
      continue;
    }
    const start=performance.now();
    await db.query('BEGIN');
    try {
      await db.query(sql);
      await db.query('INSERT INTO pv.migrations(name,hash) VALUES($1,$2)',[name,hash]);
      await db.query('COMMIT');
      console.log('Applied '+name+' in '+Math.ceil(performance.now()-start)+' ms');
    } catch (error) { await db.query('ROLLBACK'); throw error; }
  }
} finally {
  await db.query('SELECT pg_advisory_unlock(317881142)');
  db.release(); await pool.end();
}
