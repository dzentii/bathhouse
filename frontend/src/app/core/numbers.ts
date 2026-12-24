export const orderNumber = /^[1-9][0-9]{7,17}$/;
export const profileNumber = /^[1-9][0-9]{5,17}$/;

// Display-only references for staff records. Never use as a lookup key or a credential.
export function shortRef(id?: string | null): string {
  if (!id) return '—';
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return id;
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let n = BigInt('0x' + id.replaceAll('-', '').slice(0, 12));
  let code = '';
  for (let i = 0; i < 10; i++) {
    code = alphabet[Number(n % 32n)] + code;
    n >>= 5n;
  }
  return code.slice(0, 5) + '-' + code.slice(5);
}
