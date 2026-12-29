// Client-Side Google Identity Services (GSI) Token Manager for Gmail API (gmail.send)
// Stores access tokens strictly in memory — never in localStorage, sessionStorage, or IndexedDB.

export const SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events.readonly'
];

const DEFAULT_EXPIRY_S = 3599;
const EXPIRY_BUFFER_S = 300;
const AUTH_TIMEOUT_MS = 60_000;

let tokenClient = null;
let inFlightRequest = null;
let authInitialized = false;
let cachedAccessToken = null;
let tokenExpiryTime = null;
let pendingResolve = null;
let pendingReject = null;

export function resolveGoogleClientId() {
  const raw = import.meta.env?.VITE_GOOGLE_CLIENT_ID || '';
  return raw && !raw.startsWith('YOUR_CLIENT_ID') ? raw : '';
}

export function isGmailApiConfigured() {
  return Boolean(resolveGoogleClientId());
}

export function setAccessToken(token, expiresInSeconds = DEFAULT_EXPIRY_S) {
  if (!token) return;
  cachedAccessToken = token;
  tokenExpiryTime = Date.now() + (expiresInSeconds - EXPIRY_BUFFER_S) * 1000;
}

export function initGoogleAuth(clientId = resolveGoogleClientId()) {
  if (authInitialized || typeof window === 'undefined' || !window.google?.accounts?.oauth2) return;
  if (!clientId) return;

  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: clientId,
    scope: SCOPES.join(' '),
    callback: (res) => {
      const resolve = pendingResolve;
      const reject = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      if (res.error) return reject?.(new Error(res.error_description || res.error));
      if (!res.access_token) return reject?.(new Error('No access token returned by Google.'));
      if (!resolve) return;
      setAccessToken(res.access_token, res.expires_in || DEFAULT_EXPIRY_S);
      resolve(res.access_token);
    },
    error_callback: (err) => {
      const reject = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      reject?.(new Error(err?.message || err?.type || 'popup_closed_or_blocked'));
    }
  });
  authInitialized = true;
}

export function hasValidAccessToken() {
  return Boolean(cachedAccessToken && tokenExpiryTime && Date.now() < tokenExpiryTime);
}

export function clearAccessToken() {
  cachedAccessToken = null;
  tokenExpiryTime = null;
  const reject = pendingReject;
  pendingResolve = null;
  pendingReject = null;
  inFlightRequest = null;
  reject?.(new Error('Authentication cleared'));
}

export function revokeAccessToken() {
  const token = cachedAccessToken;
  clearAccessToken();
  if (token && typeof window !== 'undefined' && window.google?.accounts?.oauth2) {
    window.google.accounts.oauth2.revoke(token, () => {});
  }
}

export async function getAccessToken(options = { interactive: true }) {
  if (hasValidAccessToken() && cachedAccessToken) return cachedAccessToken;
  if (!options.interactive) throw new Error('Not authenticated');
  if (!authInitialized) initGoogleAuth();
  if (!tokenClient) {
    throw new Error('Google OAuth Client ID (VITE_GOOGLE_CLIENT_ID) is not configured.');
  }
  if (inFlightRequest) return inFlightRequest;

  const client = tokenClient;
  inFlightRequest = new Promise((resolve, reject) => {
    const tid = window.setTimeout(() => {
      if (!pendingReject) return;
      pendingResolve = null;
      pendingReject = null;
      inFlightRequest = null;
      reject(new Error('timeout: Google authorization popup timed out.'));
    }, AUTH_TIMEOUT_MS);

    pendingResolve = (t) => { window.clearTimeout(tid); inFlightRequest = null; resolve(t); };
    pendingReject = (e) => { window.clearTimeout(tid); inFlightRequest = null; reject(e); };
    try {
      client.requestAccessToken(options.prompt !== undefined ? { prompt: options.prompt } : {});
    } catch (err) {
      window.clearTimeout(tid);
      pendingResolve = null;
      pendingReject = null;
      inFlightRequest = null;
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
  return inFlightRequest;
}

export async function fetchWorkspaceApi(url, init = {}, options = { interactive: true }) {
  const token = await getAccessToken({ interactive: options.interactive });
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  const res = await fetch(url, { ...init, headers });
  if (res.status === 401) {
    clearAccessToken();
    throw new Error('401 Unauthorized: Google session expired. Please authorize again.');
  }
  if (!res.ok) {
    throw new Error(`Google API Error (${res.status}): ${(await res.text()) || res.statusText}`);
  }
  return res.status === 204 ? undefined : res.json();
}

export function encodeRfc2822ToBase64Url({ to, subject, bodyText }) {
  const safeTo = String(to || '').replace(/[\r\n]+/g, '').trim();
  const safeSubject = String(subject || '').replace(/[\r\n]+/g, ' ').trim();
  const mime = [
    `To: ${safeTo}`,
    `Subject: ${safeSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    String(bodyText || '')
  ].join('\r\n');
  let bin = '';
  for (const b of new TextEncoder().encode(mime)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sendGmailInvite({ to, subject, bodyText }) {
  const raw = encodeRfc2822ToBase64Url({ to, subject, bodyText });
  return fetchWorkspaceApi(
    'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
    { method: 'POST', body: JSON.stringify({ raw }) },
    { interactive: true }
  );
}

export async function listGoogleCalendars() {
  const data = await fetchWorkspaceApi(
    'https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=reader&maxResults=100',
    { method: 'GET' },
    { interactive: true }
  );
  const items = Array.isArray(data?.items) ? data.items : [];
  return items
    .filter((c) => !c.deleted)
    .sort((a, b) => {
      const aClassroom = String(a.id || '').includes('@group.calendar.google.com') ? 0 : 1;
      const bClassroom = String(b.id || '').includes('@group.calendar.google.com') ? 0 : 1;
      return aClassroom - bClassroom || String(a.summary || '').localeCompare(String(b.summary || ''));
    });
}

export async function fetchGoogleCalendarEvents(calendarId, { daysBack = 7, daysAhead = 60 } = {}) {
  const startIso = new Date(Date.now() - daysBack * 86400000).toISOString();
  const endIso = new Date(Date.now() + daysAhead * 86400000).toISOString();
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?singleEvents=true&orderBy=startTime&timeMin=${encodeURIComponent(startIso)}&timeMax=${encodeURIComponent(endIso)}&maxResults=50`;
  const data = await fetchWorkspaceApi(url, { method: 'GET' }, { interactive: true });
  return Array.isArray(data?.items) ? data.items : [];
}

export function googleGIconSvg() {
  return '<svg version="1.1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="18" height="18" aria-hidden="true">' +
    '<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>' +
    '<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>' +
    '<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>' +
    '<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l7.98 6.19C6.51 42.62 14.62 48 24 48z"/>' +
    '</svg>';
}
