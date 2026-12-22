/**
 * The PostgreSQL schema of the transactional outbox (`@nestjs/outbox`'s `PostgresOutboxStore`): its
 * messages, dead letters and inbox. `applyDatabaseSchema` migrates it at startup.
 */
export const OUTBOX_SCHEMA = 'nest_outbox';
