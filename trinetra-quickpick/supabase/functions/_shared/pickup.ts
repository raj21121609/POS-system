// Pickup QR/OTP derivation using Web Crypto HMAC-SHA256 (matching PickupModule).
import QRCode from 'npm:qrcode@1.5.4';
import { hmacHex, sha256 } from './util.ts';

const QR_PREFIX = 'QP1.';

function hexToBase64Url(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function deriveSecrets(pepper: string, credentialId: string) {
  const qrHex = await hmacHex(pepper, `qr:${credentialId}`);
  const token = hexToBase64Url(qrHex);
  const otpHex = await hmacHex(pepper, `otp:${credentialId}`);
  const otpNum = parseInt(otpHex.slice(0, 12), 16) % 1_000_000;
  return { qr: QR_PREFIX + token, otp: String(otpNum).padStart(6, '0') };
}

export async function deriveCredentialHashes(pepper: string, credentialId: string) {
  const { qr, otp } = await deriveSecrets(pepper, credentialId);
  const qrHash = await sha256(qr);
  const otpHash = await hmacHex(pepper, `otp-hash:${credentialId}:${otp}`);
  return { qr, otp, qrHash, otpHash };
}

export const otpHash = (pepper: string, credentialId: string, otp: string) =>
  hmacHex(pepper, `otp-hash:${credentialId}:${otp}`);

/** Pure-JS SVG QR renderer using QRCode.create (avoids Node fs/stream/pngjs in Deno). */
export function qrSvg(text: string): string {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const margin = 1;
  const total = size + margin * 2;
  let path = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (qr.modules.get(r, c)) {
        path += `M${c + margin},${r + margin}h1v1h-1z`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><path fill="#ffffff" d="M0,0h${total}v${total}H0z"/><path fill="#000000" d="${path}"/></svg>`;
}
