import crypto from 'crypto';

// Shared JWT secret configuration for HTTP auth and Socket.IO
// Production requires a strong non-template secret (>= 32 chars); development uses an ephemeral secret if omitted.
const ENV_SECRET = process.env.JWT_SECRET || '';
const WEAK_SECRETS = new Set([
  'collabdocs-secret-key-change-in-production',
  'collabdocs-super-secret-key-change-in-production-2024',
  'generate_a_strong_random_secret_here_minimum_64_characters',
  'generate_a_long_random_secret_here',
  'please_change_to_a_random_64_char_secret_xxxxxxxxxxxxxxxx',
]);

function isWeakSecret(secret: string): boolean {
  if (!secret || secret.length < 32) return true;
  if (WEAK_SECRETS.has(secret)) return true;
  if (/please[_-]?change|change[_-]?in[_-]?production|your[_-]?secret|xxxx+/i.test(secret)) return true;
  if (new Set(secret).size < 10) return true;
  return false;
}

const isWeak = isWeakSecret(ENV_SECRET);

if (isWeak) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('[Startup Failed] Production requires a strong non-template JWT_SECRET (>= 32 random chars). Generate with: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"');
  }
  console.warn('[Warning] JWT_SECRET missing or weak; using ephemeral development secret (tokens invalidate on restart)');
}

export const JWT_SECRET = isWeak ? crypto.randomBytes(48).toString('hex') : ENV_SECRET;
export const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '24h';
