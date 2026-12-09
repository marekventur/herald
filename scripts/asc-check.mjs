// CI preflight: can this App Store Connect API key authenticate?
//   ASC_KEY_ID=… ASC_ISSUER_ID=… node scripts/asc-check.mjs <path-to-.p8>
import crypto from "node:crypto";
import fs from "node:fs";

const keyId = process.env.ASC_KEY_ID;
const issuer = process.env.ASC_ISSUER_ID;
const pem = fs.readFileSync(process.argv[2], "utf8");
const method = "GET", path = "/v1/apps?filter[bundleId]=uk.computerthings.herald", body = undefined;
console.log(`key ${keyId}, issuer ${issuer?.slice(0, 8)}…, pem ${pem.length} bytes, ${pem.trim().split("\n").length} lines`);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const unsigned = `${b64({ alg: "ES256", kid: keyId, typ: "JWT" })}.${b64({ iss: issuer, iat: now, exp: now + 600, aud: "appstoreconnect-v1" })}`;
const sig = crypto.sign("sha256", Buffer.from(unsigned), { key: pem, dsaEncoding: "ieee-p1363" }).toString("base64url");
const res = await fetch(`https://api.appstoreconnect.apple.com${path}`, {
  method,
  headers: { authorization: `Bearer ${unsigned}.${sig}`, ...(body ? { "content-type": "application/json" } : {}) },
  body,
});
const text = await res.text();
console.log(res.status);
console.log(text.slice(0, 300));
if (res.status !== 200) process.exit(1);
