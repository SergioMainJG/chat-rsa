import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';

const REPO_SQL_PATH = fileURLToPath(new URL('../../../../sql/index.sql', import.meta.url));

/**
 * Applies the idempotent PostgreSQL schema (`sql/index.sql`: `uuidv7()`, tables, indexes, and
 * triggers) using a single short-lived connection.
 */
export async function applyDatabaseSchema(connectionUrl: string): Promise<void> {
  const sqlPath = resolveSchemaPath();
  const ddl = await readFile(sqlPath, 'utf8');
  const pool = new Pool({
    connectionString: normalizePgConnectionUrl(connectionUrl),
    max: 1,
  });
  try {
    await pool.query(ddl);
  } finally {
    await pool.end();
  }
}

/**
 * Upgrades `sslmode=prefer|require|verify-ca` to explicit `verify-full` so pg-connection-string
 * preserves its current TLS verification semantics without emitting the v3 deprecation warning.
 */
export function normalizePgConnectionUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const sslMode = parsed.searchParams.get('sslmode');
    if (
      (sslMode === 'prefer' || sslMode === 'require' || sslMode === 'verify-ca') &&
      !parsed.searchParams.has('uselibpqcompat')
    ) {
      parsed.searchParams.set('sslmode', 'verify-full');
      return parsed.toString();
    }
  } catch {
    // Non-URL connection strings pass through unchanged.
  }
  return raw;
}

function resolveSchemaPath(): string {
  if (existsSync(REPO_SQL_PATH)) {
    return REPO_SQL_PATH;
  }
  return resolve(process.cwd(), 'sql/index.sql');
}
