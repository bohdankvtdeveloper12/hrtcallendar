/** SHA-256 hex of UTF-8 string (matches Node `crypto.createHash("sha256").digest("hex")`). */
export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  const bytes = new Uint8Array(buf);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/** 48 random bytes, base64url (same shape as Node `randomBytes(48).toString("base64url")`). */
export function randomBase64Url(bytesLen = 48): string {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const b64 = btoa(binary);
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
