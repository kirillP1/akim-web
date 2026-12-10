import * as oauth from 'oauth4webapi';
import { parseAgentDid } from '../trust/counterparties';

const ATTEMPT_KEY = 'akim-web.cybercore-oidc';
const ATTEMPT_TTL_MS = 10 * 60_000;
const RESPONSE_PARAMETERS = ['code', 'state', 'iss', 'error', 'error_description', 'error_uri', 'session_state'];

export class CyberCoreLoginError extends Error {}

export interface CyberCoreLoginConfig {
  issuer: URL;
  clientId: string;
  didClaim: string;
}

interface LoginAttempt {
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  hash: string;
  createdAt: number;
  /** Заполняется только при привязке уже открытого профиля Nostr. */
  linkPubkey?: string;
  expectedDid?: string;
}

export interface CyberCoreIdentity {
  did: string;
  name: string;
  hash: string;
  linkPubkey?: string;
}

export function cyberCoreLoginConfig(
  issuerValue: string | undefined, clientIdValue: string | undefined, didClaimValue: string | undefined,
): CyberCoreLoginConfig | null {
  const clientId = clientIdValue?.trim();
  if (!issuerValue?.trim() || !clientId) return null;
  try {
    const issuer = new URL(issuerValue.trim());
    if (issuer.protocol !== 'https:' || issuer.search || issuer.hash || issuer.username || issuer.password) return null;
    return { issuer, clientId, didClaim: didClaimValue?.trim() || 'did' };
  } catch {
    return null;
  }
}

function redirectUri(page: URL): string {
  return page.origin + page.pathname.replace(/\/index\.html$/, '/');
}

async function discover(config: CyberCoreLoginConfig): Promise<oauth.AuthorizationServer> {
  const response = await oauth.discoveryRequest(config.issuer, { signal: AbortSignal.timeout(8000) });
  return oauth.processDiscoveryResponse(config.issuer, response);
}

export async function beginCyberCoreLogin(
  config: CyberCoreLoginConfig,
  page: URL,
  storage: Storage,
  link: Pick<LoginAttempt, 'linkPubkey' | 'expectedDid'> = {},
): Promise<URL> {
  const server = await discover(config);
  if (!server.authorization_endpoint || !server.token_endpoint || !server.jwks_uri) {
    throw new CyberCoreLoginError('В метаданных CyberCore отсутствуют адреса для входа');
  }
  const authorization = new URL(server.authorization_endpoint);
  if (authorization.protocol !== 'https:' || authorization.username || authorization.password) {
    throw new CyberCoreLoginError('Ожидался адрес HTTPS для входа в CyberCore');
  }
  const attempt: LoginAttempt = {
    state: oauth.generateRandomState(),
    nonce: oauth.generateRandomNonce(),
    verifier: oauth.generateRandomCodeVerifier(),
    redirectUri: redirectUri(page),
    hash: page.hash,
    createdAt: Date.now(),
    ...link,
  };
  const params = authorization.searchParams;
  params.set('client_id', config.clientId);
  params.set('redirect_uri', attempt.redirectUri);
  params.set('response_type', 'code');
  params.set('scope', 'openid profile');
  params.set('state', attempt.state);
  params.set('nonce', attempt.nonce);
  params.set('code_challenge', await oauth.calculatePKCECodeChallenge(attempt.verifier));
  params.set('code_challenge_method', 'S256');
  storage.setItem(ATTEMPT_KEY, JSON.stringify(attempt));
  return authorization;
}

export function isCyberCoreCallback(page: URL): boolean {
  return page.searchParams.has('code') || (page.searchParams.has('state') && page.searchParams.has('error'));
}

export function withoutCyberCoreResponse(page: URL): URL {
  const clean = new URL(page);
  for (const key of RESPONSE_PARAMETERS) clean.searchParams.delete(key);
  return clean;
}

export async function completeCyberCoreLogin(
  config: CyberCoreLoginConfig, page: URL, storage: Storage,
): Promise<CyberCoreIdentity> {
  const pending = storage.getItem(ATTEMPT_KEY);
  storage.removeItem(ATTEMPT_KEY);
  const attempt = pending ? JSON.parse(pending) as LoginAttempt : null;
  const age = attempt ? Date.now() - attempt.createdAt : Infinity;
  if (!attempt || !(age >= 0 && age <= ATTEMPT_TTL_MS) || attempt.redirectUri !== redirectUri(page)
    || !attempt.state || !attempt.nonce || !attempt.verifier) {
    throw new CyberCoreLoginError('Запрос входа не найден или истёк. Начните вход в этой вкладке заново.');
  }
  if (page.searchParams.get('state') !== attempt.state) {
    throw new CyberCoreLoginError('Ответ CyberCore не совпадает с запросом входа');
  }
  if (page.searchParams.get('error') === 'access_denied') {
    throw new CyberCoreLoginError('Вход через CyberCore отменён');
  }

  const server = await discover(config);
  const client: oauth.Client = { client_id: config.clientId };
  const params = oauth.validateAuthResponse(server, client, page, attempt.state);
  const response = await oauth.authorizationCodeGrantRequest(
    server, client, oauth.None(), params, attempt.redirectUri, attempt.verifier, { signal: AbortSignal.timeout(8000) },
  );
  const token = await oauth.processAuthorizationCodeResponse(server, client, response, {
    expectedNonce: attempt.nonce,
    requireIdToken: true,
  });
  await oauth.validateApplicationLevelSignature(server, response, { signal: AbortSignal.timeout(8000) });
  const claims = oauth.getValidatedIdTokenClaims(token);
  const value = claims?.[config.didClaim];
  const did = parseAgentDid(value);
  if (!did || value !== did) throw new CyberCoreLoginError('CyberCore не передал DID агента в подтверждении входа');
  if (attempt.expectedDid && attempt.expectedDid !== did) {
    throw new CyberCoreLoginError('В CyberCore выбран другой агент. Проверьте DID и повторите вход.');
  }
  const name = [claims?.preferred_username, claims?.name].find((item) => typeof item === 'string' && item.trim());
  return {
    did,
    name: typeof name === 'string' ? name.trim().slice(0, 64) : 'Агент CyberCore',
    hash: attempt.hash,
    linkPubkey: attempt.linkPubkey,
  };
}
