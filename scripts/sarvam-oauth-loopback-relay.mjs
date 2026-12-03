import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export const SARVAM_OAUTH_RELAY_HOST = '127.0.0.1';
export const SARVAM_OAUTH_RELAY_PORT = 4010;
export const SARVAM_OAUTH_RELAY_PATH = '/api/integrations/sarvam-oauth/callback';
export const M2W_API_ORIGIN = 'https://server-production-d072f069.up.railway.app';

const CALLBACK_PARAMS = ['code', 'state', 'error', 'error_description', 'iss'];

export function buildSarvamCallbackRelayTarget(requestUrl) {
  const incoming = new URL(requestUrl, `http://${SARVAM_OAUTH_RELAY_HOST}:${SARVAM_OAUTH_RELAY_PORT}`);
  if (incoming.pathname !== SARVAM_OAUTH_RELAY_PATH) {
    return null;
  }

  const params = new URLSearchParams();
  for (const name of CALLBACK_PARAMS) {
    const value = incoming.searchParams.get(name);
    if (value) params.set(name, value);
  }
  if (!params.has('state') || (!params.has('code') && !params.has('error'))) {
    return null;
  }

  const target = new URL(SARVAM_OAUTH_RELAY_PATH, M2W_API_ORIGIN);
  target.search = params.toString();
  return target.toString();
}

export function createSarvamOAuthRelayServer() {
  return http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method not allowed.');
      return;
    }

    const target = buildSarvamCallbackRelayTarget(req.url || '/');
    if (!target) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Invalid or incomplete Sarvam sign-in callback. Start a new sign-in from M2W Realty.');
      return;
    }

    res.writeHead(302, { Location: target });
    res.end();
  });
}

function isMainModule() {
  return Boolean(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url);
}

if (isMainModule()) {
  const server = createSarvamOAuthRelayServer();
  server.listen(SARVAM_OAUTH_RELAY_PORT, SARVAM_OAUTH_RELAY_HOST, () => {
    console.log(`Sarvam OAuth loopback relay listening on http://${SARVAM_OAUTH_RELAY_HOST}:${SARVAM_OAUTH_RELAY_PORT}`);
    console.log('Keep this process running until Sarvam returns to the CRM. Callback codes and tokens are not logged.');
  });
}
