import { type } from 'arktype';

const NAME_PATTERN = /^[\p{L}\p{N}]+$/u;

export type SignInModel = {
  name: string;
  password: string;
};

export type SignUpModel = {
  acceptedTerms: boolean;
  name: string;
  password: string;
};

const NameSchema = type('string')
  .pipe((value) => value.trim())
  .to('1 <= string <= 64')
  .narrow((value, ctx) =>
    NAME_PATTERN.test(value) ? true : ctx.mustBe('letters and numbers only, without spaces'),
  );

const PasswordSchema = type('1 <= string <= 256');

export const signInFormSchema = type({
  name: NameSchema,
  password: PasswordSchema,
});

export const signUpFormSchema = type({
  acceptedTerms: type('boolean').narrow((value, ctx) => (value ? true : ctx.mustBe('accepted'))),
  name: NameSchema,
  password: PasswordSchema,
});

const SPANISH_SERVER_ERRORS: Readonly<Record<string, string>> = {
  'An unexpected error occurred': 'Ocurrió un error inesperado.',
  'Invalid credentials': 'Credenciales inválidas.',
  'Invalid or expired token': 'Tu sesión expiró. Vuelve a iniciar sesión.',
  'Missing or invalid token': 'Tu sesión no es válida. Inicia sesión de nuevo.',
  'Name is required': 'Escribe tu nombre de usuario.',
  'Name must be at most 64 characters': 'El nombre de usuario puede tener hasta 64 caracteres.',
  'Name must contain only letters and numbers, without spaces':
    'Usa solo letras y números, sin espacios.',
  'Origin not allowed': 'Origen no permitido.',
  'Password is required': 'Escribe tu contraseña.',
  'Password is too weak': 'La contraseña es muy débil. Usa una frase más larga o menos predecible.',
  'Password must be at most 256 characters': 'La contraseña puede tener hasta 256 caracteres.',
  'Too many requests': 'Demasiadas peticiones. Espera un momento e inténtalo de nuevo.',
  'Too many sign-in attempts': 'Demasiados intentos. Espera un momento e inténtalo de nuevo.',
  'User already exists': 'Ese nombre de usuario ya existe.',
  'Validation failed': 'Revisa los campos marcados.',
  'You must accept the terms and conditions': 'Debes aceptar los Términos y Condiciones.',
};

/** Translates known English API error messages to Spanish when running in the `es` locale. */
export function translateAuthError(message: string, isSpanish: boolean): string {
  if (!isSpanish) {
    return message;
  }
  return SPANISH_SERVER_ERRORS[message] ?? message;
}
