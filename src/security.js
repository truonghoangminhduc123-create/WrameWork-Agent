const enc = new TextEncoder();
const dec = new TextDecoder();

function fromB64(s) { return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }
function toB64(bytes) { return btoa(String.fromCharCode(...new Uint8Array(bytes))); }

async function aesKey(secret) {
  if (!secret) throw new Error("Missing ENCRYPTION_KEY Worker secret.");
  const raw = fromB64(secret);
  if (raw.length !== 32) throw new Error("ENCRYPTION_KEY must be base64-encoded 32 random bytes.");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(value, secret) {
  const key = await aesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(value)));
  return { v: 1, iv: toB64(iv), data: toB64(data) };
}

export async function unseal(box, secret) {
  if (!box) return null;
  const key = await aesKey(secret);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(box.iv) }, key, fromB64(box.data));
  return JSON.parse(dec.decode(plain));
}

function safeEqual(a, b) {
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

async function sign(value, secret) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(value));
  return toB64(new Uint8Array(sig)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

export async function createSessionCookie(secret, ttlSeconds = 604800) {
  const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + ttlSeconds, nonce: crypto.randomUUID() })).replace(/=/g, "");
  return payload + "." + await sign(payload, secret);
}

export async function verifySessionCookie(token, secret) {
  if (!token || !secret) return false;
  const [payload, signature] = token.split(".");
  if (!payload || !signature || !safeEqual(await sign(payload, secret), signature)) return false;
  try { return JSON.parse(atob(payload)).exp > Math.floor(Date.now() / 1000); } catch { return false; }
}

export function getCookie(request, name) {
  return (request.headers.get("Cookie") || "").split(";").map(x => x.trim()).find(x => x.startsWith(name + "="))?.slice(name.length + 1) || "";
}
