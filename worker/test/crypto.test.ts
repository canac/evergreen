import assert from "node:assert/strict";
import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import { describe, test } from "node:test";
import { appJwt, pkcs8FromPem } from "../src/github.ts";
import { verifySignature } from "../src/signature.ts";

const decode = (part: string): unknown => JSON.parse(Buffer.from(part, "base64url").toString());

await describe("verifySignature", async () => {
  const secret = "It's a Secret to Everybody";
  const body = new TextEncoder().encode("Hello, World!").buffer;
  // The example from GitHub's "Validating webhook deliveries" docs.
  const expected = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

  await test("accepts a matching signature", async () => {
    assert.equal(await verifySignature(secret, body, expected), true);
    const computed = `sha256=${createHmac("sha256", secret).update("Hello, World!").digest("hex")}`;
    assert.equal(computed, expected);
  });

  await test("rejects bad, malformed and missing signatures", async () => {
    const flipped = `${expected.slice(0, -1)}8`;
    const headers = [flipped, expected.replace("sha256=", "sha1="), "sha256=zz", "", null];
    const results = await Promise.all(
      headers.map((header) => verifySignature(secret, body, header)),
    );
    assert.deepEqual(
      results,
      headers.map(() => false),
    );
    assert.equal(await verifySignature("other", body, expected), false);
    assert.equal(await verifySignature("", body, expected), false);
  });
});

await describe("appJwt", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "pem" });

  await test("decodes a PKCS#8 key", () => {
    const der = privateKey.export({ type: "pkcs8", format: "der" });
    assert.deepEqual(Buffer.from(pkcs8FromPem(pkcs8)), der);
  });

  await test("signs an RS256 JWT for the client ID", async () => {
    const jwt = await appJwt("Iv23client", pkcs8, 1_700_000_000_000);
    const [header, payload, signature] = jwt.split(".");
    assert.ok(header && payload && signature);
    assert.deepEqual(decode(header), { alg: "RS256", typ: "JWT" });
    assert.deepEqual(decode(payload), {
      iat: 1_699_999_940,
      exp: 1_700_000_540,
      iss: "Iv23client",
    });
    const verifier = createVerify("RSA-SHA256").update(`${header}.${payload}`);
    assert.equal(verifier.verify(publicKey, Buffer.from(signature, "base64url")), true);
  });

  await test("rejects non-PEM keys", () => {
    assert.throws(() => pkcs8FromPem("not a key"), /must be PKCS#8/);
  });
});
