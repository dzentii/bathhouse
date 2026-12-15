import qr from 'qrcode-generator';

export function passQr(code?: string): string {
  if (!code) return '';
  const q = qr(0, 'M');
  q.addData(code);
  q.make();
  return q.createDataURL(5, 20);
}

export function manualPassCode(code?: string) {
  return code?.length === 24 ? code.match(/.{6}/g)?.join(' ') : undefined;
}
