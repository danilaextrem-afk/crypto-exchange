/**
 * Passkeys: settings from the environment.
 *
 *   PASSKEYS                    on | off. Unset: on outside production; in production on only when
 *                               PASSKEY_ORIGINS is set. PASSKEYS=on in production with no origins is
 *                               a configuration error (the server refuses to start).
 *   PASSKEY_RP_ID               the domain credentials are scoped to (default: localhost outside production)
 *   PASSKEY_RP_NAME             shown by the browser (default: VeltriX)
 *   PASSKEY_ORIGINS             exact origins of the website, comma-separated (https://app.example.com).
 *                               Default outside production: the local Expo web and backend ports.
 *   PASSKEY_USER_VERIFICATION   required (default) | preferred — for adding a passkey and for using it
 *                               as a second factor. Sign-in WITHOUT a password always requires it.
 */

export interface PasskeyConfig {
  readonly enabled: boolean;
  readonly rpId: string;
  readonly rpName: string;
  readonly origins: readonly string[];
  readonly requireUserVerification: boolean;
}

const DEV_ORIGINS = ['http://localhost:8081', 'http://localhost:8080', 'http://localhost:19006'];
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/** Reads the settings; problems are appended to `problems` (the caller refuses to start on any). */
export function readPasskeyConfig(env: Readonly<Record<string, string | undefined>>, production: boolean, problems: string[]): PasskeyConfig {
  const switchValue = (env.PASSKEYS ?? '').trim().toLowerCase();
  if (switchValue !== '' && switchValue !== 'on' && switchValue !== 'off') problems.push('PASSKEYS must be on or off');
  const rpId = (env.PASSKEY_RP_ID ?? '').trim().toLowerCase() || (production ? '' : 'localhost');
  const rpName = (env.PASSKEY_RP_NAME ?? '').trim().slice(0, 64) || 'VeltriX';
  const explicitOrigins = list(env.PASSKEY_ORIGINS);
  const origins = explicitOrigins.length > 0 ? explicitOrigins : production ? [] : DEV_ORIGINS;
  const uv = (env.PASSKEY_USER_VERIFICATION ?? 'required').trim().toLowerCase();
  if (uv !== 'required' && uv !== 'preferred') problems.push('PASSKEY_USER_VERIFICATION must be required or preferred');
  const enabled = switchValue === 'off' ? false : switchValue === 'on' ? true : !production || explicitOrigins.length > 0;
  const config: PasskeyConfig = { enabled, rpId, rpName, origins, requireUserVerification: uv !== 'preferred' };
  if (!enabled) return config;

  if (origins.length === 0) {
    problems.push('PASSKEYS=on needs PASSKEY_ORIGINS (the exact https origins of the website) in production');
    return config;
  }
  if (!DOMAIN_RE.test(rpId)) problems.push('PASSKEY_RP_ID must be a domain name like example.com (no scheme, port or path)');
  for (const origin of origins) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      problems.push(`PASSKEY_ORIGINS: ${origin.slice(0, 80)} is not an origin`);
      continue;
    }
    if (url.origin !== origin) {
      problems.push(`PASSKEY_ORIGINS: ${origin.slice(0, 80)} must be an exact origin like https://app.example.com`);
      continue;
    }
    const local = url.hostname === 'localhost';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local && !production)) problems.push(`PASSKEY_ORIGINS: ${origin.slice(0, 80)} must use https (http only for localhost outside production)`);
    // The RP ID must be the origin's host or a registrable suffix of it (WebAuthn §5.1.3/§13.4.9).
    if (url.hostname !== rpId && !url.hostname.endsWith(`.${rpId}`)) problems.push(`PASSKEY_ORIGINS: ${origin.slice(0, 80)} is not within PASSKEY_RP_ID`);
  }
  return config;
}
