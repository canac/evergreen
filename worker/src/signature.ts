const encoder = new TextEncoder();

const hexToBytes = (hex: string) => {
  if (!/^(?:[\da-f]{2})+$/i.test(hex)) {
    return null;
  }
  return Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
};

/** Checks an `X-Hub-Signature-256` header against the HMAC-SHA256 of the raw request body. */
export const verifySignature = async (
  secret: string,
  body: ArrayBuffer,
  header: string | null,
): Promise<boolean> => {
  const signature = header?.startsWith("sha256=") ? hexToBytes(header.slice(7)) : null;
  if (!signature || secret === "") {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, signature, body);
};
