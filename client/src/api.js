const TOKEN_KEY = 'creative.token';

// Same-origin in production, on purpose. The site proxies /api and /uploads to the API
// through Vercel rewrites (see vercel.json), so a browser never talks to the API host
// directly: a phone whose network blocks or challenges that host still works, and the calls
// are same-origin so CORS does not apply to them at all. VITE_API_BASE_URL is kept for local
// development only (the Vite dev proxy or a LAN address), and is ignored in a production
// build so a stale value in the host's settings cannot point the live site at the API again.
const configured = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');
export const API_BASE = import.meta.env.PROD ? '' : configured;

export function assetUrl(path) {
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) return path;
  return `${API_BASE}${path}`;
}

export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

/**
 * Thin fetch wrapper. JSON by default; pass a FormData body for uploads.
 */
export async function api(path, { method = 'GET', body, auth = true, headers: extraHeaders } = {}) {
  const headers = { ...(extraHeaders || {}) };
  const token = getToken();
  if (auth && token) headers.Authorization = `Bearer ${token}`;

  let payload = body;
  if (body && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const res = await fetch(`${API_BASE}/api${path}`, { method, headers, body: payload });
  const isJson = res.headers.get('content-type')?.includes('application/json');
  const data = isJson ? await res.json() : null;

  if (!res.ok) {
    const message = data?.error || `Request failed (${res.status})`;
    const error = new Error(message);
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
}
