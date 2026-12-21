import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const files = [
  'contracts/auth.contract.ts',
  'contracts/error.contract.ts',
  'contracts/messaging.contract.ts',
  'contracts/messaging.socket.contract.ts',
  'i18n/i18n.locale.ts',
];

describe('src/shared keeps packages/contracts as the single source', () => {
  test.each(files)('%s only re-exports packages/contracts', (file) => {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').trim();
    expect(source).toMatch(/^export (?:type )?\* from '\.\.\/\.\.\/\.\.\/packages\/contracts\/src\/[\w.]+\.ts';$/u);
  });
});
