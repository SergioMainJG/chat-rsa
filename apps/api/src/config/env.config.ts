import { type } from 'arktype';

/** Environment the API accepts; undeclared variables are dropped. */
export const EnvSchema = type({
  NODE_ENV: "'development' | 'production' | 'test' = 'development'",
  PORT: type('string.integer.parse').to('1 <= number.integer <= 65535').default('3000'),
  /** Directory with the Angular build; defaults to `apps/api/public`. */
  'STATIC_ROOT?': 'string > 0',
}).onUndeclaredKey('delete');

export type Env = typeof EnvSchema.infer;

/** `ConfigModule` validator: returns the parsed env or throws, so the app stops at startup. */
export function validateEnv(raw: Record<string, unknown>): Env {
  const env = EnvSchema(raw);
  if (env instanceof type.errors) {
    throw new TypeError(`Invalid environment: ${env.summary}`);
  }
  return env;
}
