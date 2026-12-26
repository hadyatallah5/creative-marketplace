const STORAGE_KEY = 'creative.buyer';

/**
 * A buyer has no account in this shop: checkout is a name and a phone number. But a buyer
 * still has the right to come back and see what he ordered, so the browser keeps one long
 * random number that means "these orders are mine". It is sent with every order and asked
 * for again when the buyer returns, which is what makes a guest's own order list possible
 * without a login.
 */
function randomToken() {
  const bytes = new Uint8Array(16);
  if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
    window.crypto.getRandomValues(bytes);
  } else {
    // Old browser: still unguessable enough for an order history, and the server refuses
    // anything that is not 16-128 hex characters.
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function getBuyerToken({ create = true } = {}) {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored) return stored;
    if (!create) return null;
    const token = randomToken();
    window.localStorage.setItem(STORAGE_KEY, token);
    return token;
  } catch {
    // Private mode: the order still goes through, it just cannot be listed later.
    return null;
  }
}
