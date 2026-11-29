// The plugin's WebCrypto implementation must reproduce docs/API.md's test vectors exactly.
import assert from "assert/strict";
import { buildPlugin } from "./helpers.mjs";

const { cryptoMod: c } = await buildPlugin();
const Kb64 = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const token = "fnk_" + "0123456789abcdef".repeat(3);

const p = c.parseConnectionKey(`${token}.${Kb64}`);
assert.equal(p.ok, true);
assert.equal(p.token, token);
assert.deepEqual([...p.K], [...Array(32).keys()]);
assert.equal(c.b64urlEncode(p.K), Kb64);
assert.equal(c.parseConnectionKey(token).reason, "old");
assert.equal(c.parseConnectionKey(`  ${token}  `).reason, "old");
assert.equal(c.parseConnectionKey("").reason, "empty");
assert.equal(c.parseConnectionKey(`${token}.short`).reason, "invalid");
assert.equal(c.parseConnectionKey(`nope.${Kb64}`).reason, "invalid");

const raw = await c.deriveRaw(p.K);
assert.equal(c.hex(raw.enc), "85904846251097ff6c81c6d1fcf774335a5831379d2d34855cec446fee08f3f0");
assert.equal(raw.kid, "b212d3d92ccb4aac");

const k = await c.deriveKeys(p.K);
assert.equal(k.kid, "b212d3d92ccb4aac");
assert.equal(await c.noteRef(k, "n-1"), "8baa8589935b0426c38eec12eba0b434");

const note = { id: "n-1", title: "Hi", type: "text", body: "Hello", pinned: false, mode: "sync", createdAt: 1, updatedAt: 2, deleted: false };
const DATA =
	"BwcHBwcHBwcHBwcH7-5DX2N2wcoJiTU19JizwXRaaujtdTX63BMOV0s4Qo3Z1v-k0cHucQbJO7dbOluc5zhcdGqw_eEn1JK4nQhA0k3wNgjvF4NWGNWtnMyyLyJEP8DiFRChGEszQ9xKU7kQKric4R3wphg8Eo9m9K1ribMXEmIrZkIRZ-Z8eonyHGkrDMHBbHwPBKVBj4Ef6ZKT1T6hklMNEiuu67-qjWk";
assert.equal(await c.seal(k, note, new Uint8Array(12).fill(7)), DATA);
assert.deepEqual(await c.open(k, DATA), { v: 1, note });

// Random IVs round-trip; tampering and a wrong key are rejected.
const sealed = await c.seal(k, note);
assert.notEqual(sealed, DATA);
assert.deepEqual((await c.open(k, sealed)).note, note);
const flipped = sealed.slice(0, 30) + (sealed[30] === "A" ? "B" : "A") + sealed.slice(31);
await assert.rejects(c.open(k, flipped));
const other = await c.deriveKeys(new Uint8Array(32).fill(9));
await assert.rejects(c.open(other, DATA));

// Standard base64 for audio, large enough to need chunking.
const big = new Uint8Array(300_000).map((_, i) => (i * 31) & 255);
const b64 = c.b64Encode(big);
assert.equal(b64, Buffer.from(big).toString("base64"));
assert.deepEqual(c.b64Decode(b64), big);

console.log("ok - crypto test vectors from docs/API.md (parse key, encKey, kid, ref, data, round-trip, tamper, base64)");
