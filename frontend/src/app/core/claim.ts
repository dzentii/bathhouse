import { uuidv4 } from './format';
export type Claim = { secret: string; key: string };
const prefix = 'sb-claim:';
const memory = new Map<string, Claim>();
export function captureClaim() {
  const match = location.pathname.match(/^\/payment\/([\da-f-]+)\/?$/i);
  if (!match || !location.hash.startsWith('#claim=')) return;
  const secret = new URLSearchParams(location.hash.slice(1)).get('claim');
  history.replaceState(history.state, '', location.pathname + location.search);
  const id = match[1];
  if (!secret || readClaim(id)?.secret === secret) return;
  const item = { secret, key: uuidv4() };
  memory.set(id, item);
  try {
    sessionStorage.setItem(prefix + id, JSON.stringify(item));
  } catch {}
}
export function readClaim(id: string): Claim | null {
  try {
    return memory.get(id) ?? JSON.parse(sessionStorage.getItem(prefix + id) || 'null');
  } catch {
    return memory.get(id) ?? null;
  }
}
export function forgetClaim(id: string) {
  memory.delete(id);
  try {
    sessionStorage.removeItem(prefix + id);
  } catch {}
}
export function clearClaims() {
  memory.clear();
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith(prefix)) sessionStorage.removeItem(key);
    }
  } catch {}
}
