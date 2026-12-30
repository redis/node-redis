import { performance } from 'node:perf_hooks';
import fs from 'node:fs';

// Standalone zero-dependency benchmark comparing the previous toUTF8Array()
// implementation with the inline zero-allocation CRC16 path in
// `packages/client/lib/utils/calculate-slot.ts`.
// Run: node benchmark/lib/calculate-slot/index.js

const src = fs.readFileSync(new URL('../../../packages/client/lib/utils/calculate-slot.ts', import.meta.url), 'utf8');
const lookupMatch = src.match(/const lookup = \[[\s\S]*?\];/);
const lookup = new Function(`${lookupMatch[0]}; return lookup;`)();

function toUTF8Array(str) {
  let char;
  let i = 0;
  let p = 0;
  const utf8 = [];
  const len = str.length;
  for (; i < len; i++) {
    char = str.charCodeAt(i);
    if (char < 128) utf8[p++] = char;
    else if (char < 2048) {
      utf8[p++] = (char >> 6) | 192;
      utf8[p++] = (char & 63) | 128;
    } else if ((char & 0xfc00) === 0xd800 && i + 1 < len && (str.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      char = 0x10000 + ((char & 0x03ff) << 10) + (str.charCodeAt(++i) & 0x03ff);
      utf8[p++] = (char >> 18) | 240;
      utf8[p++] = ((char >> 12) & 63) | 128;
      utf8[p++] = ((char >> 6) & 63) | 128;
      utf8[p++] = (char & 63) | 128;
    } else {
      utf8[p++] = (char >> 12) | 224;
      utf8[p++] = ((char >> 6) & 63) | 128;
      utf8[p++] = (char & 63) | 128;
    }
  }
  return utf8;
}

function generateBefore(value) {
  let start = -1;
  let done = false;
  let result = 0;
  let resultHash = 0;
  const utf8 = typeof value === 'string' ? toUTF8Array(value) : value;
  for (let i = 0; i < utf8.length; i++) {
    const char = utf8[i];
    if (done || start === -1) {
      if (!done && char === 0x7b) start = i + 1;
    } else if (char !== 0x7d) {
      resultHash = lookup[(char ^ (resultHash >> 8)) & 0xff] ^ (resultHash << 8);
    } else if (i !== start) {
      return resultHash & 0x3fff;
    } else {
      done = true;
    }
    result = lookup[(char ^ (result >> 8)) & 0xff] ^ (result << 8);
  }
  return result & 0x3fff;
}

function generateAfter(value) {
  let start = -1;
  let done = false;
  let result = 0;
  let resultHash = 0;
  let bytePos = 0;
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const code = value.charCodeAt(i);
    if (code < 128) {
      bytePos++;
      if (done || start === -1) {
        if (!done && code === 0x7b) start = bytePos;
      } else if (code !== 0x7d) {
        resultHash = lookup[(code ^ (resultHash >> 8)) & 0xff] ^ (resultHash << 8);
      } else if (bytePos - 1 !== start) {
        return resultHash & 0x3fff;
      } else {
        done = true;
      }
      result = lookup[(code ^ (result >> 8)) & 0xff] ^ (result << 8);
    } else if (code < 2048) {
      const b0 = (code >> 6) | 192;
      const b1 = (code & 63) | 128;
      result = lookup[(b0 ^ (result >> 8)) & 0xff] ^ (result << 8);
      result = lookup[(b1 ^ (result >> 8)) & 0xff] ^ (result << 8);
      if (!done && start !== -1) {
        resultHash = lookup[(b0 ^ (resultHash >> 8)) & 0xff] ^ (resultHash << 8);
        resultHash = lookup[(b1 ^ (resultHash >> 8)) & 0xff] ^ (resultHash << 8);
      }
      bytePos += 2;
    } else if ((code & 0xfc00) === 0xd800 && i + 1 < len && (value.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      const cp = 0x10000 + ((code & 0x03ff) << 10) + (value.charCodeAt(++i) & 0x03ff);
      const b0 = (cp >> 18) | 240;
      const b1 = ((cp >> 12) & 63) | 128;
      const b2 = ((cp >> 6) & 63) | 128;
      const b3 = (cp & 63) | 128;
      result = lookup[(b0 ^ (result >> 8)) & 0xff] ^ (result << 8);
      result = lookup[(b1 ^ (result >> 8)) & 0xff] ^ (result << 8);
      result = lookup[(b2 ^ (result >> 8)) & 0xff] ^ (result << 8);
      result = lookup[(b3 ^ (result >> 8)) & 0xff] ^ (result << 8);
      if (!done && start !== -1) {
        resultHash = lookup[(b0 ^ (resultHash >> 8)) & 0xff] ^ (resultHash << 8);
        resultHash = lookup[(b1 ^ (resultHash >> 8)) & 0xff] ^ (resultHash << 8);
        resultHash = lookup[(b2 ^ (resultHash >> 8)) & 0xff] ^ (resultHash << 8);
        resultHash = lookup[(b3 ^ (resultHash >> 8)) & 0xff] ^ (resultHash << 8);
      }
      bytePos += 4;
    } else {
      const b0 = (code >> 12) | 224;
      const b1 = ((code >> 6) & 63) | 128;
      const b2 = (code & 63) | 128;
      result = lookup[(b0 ^ (result >> 8)) & 0xff] ^ (result << 8);
      result = lookup[(b1 ^ (result >> 8)) & 0xff] ^ (result << 8);
      result = lookup[(b2 ^ (result >> 8)) & 0xff] ^ (result << 8);
      if (!done && start !== -1) {
        resultHash = lookup[(b0 ^ (resultHash >> 8)) & 0xff] ^ (resultHash << 8);
        resultHash = lookup[(b1 ^ (resultHash >> 8)) & 0xff] ^ (resultHash << 8);
        resultHash = lookup[(b2 ^ (resultHash >> 8)) & 0xff] ^ (resultHash << 8);
      }
      bytePos += 3;
    }
  }
  return result & 0x3fff;
}

const sampleKeys = Array.from({ length: 1000 }, (_, i) =>
  i % 4 === 0 ? `{tenant:${i}}:session:abc` : `app:prod:user:${i}:profile`
);

for (let i = 0; i < sampleKeys.length; i++) {
  generateBefore(sampleKeys[i]);
  generateAfter(sampleKeys[i]);
}

let s1 = 0;
let s2 = 0;
const rounds = 500;

let t = performance.now();
for (let r = 0; r < rounds; r++) {
  for (let i = 0; i < sampleKeys.length; i++) s1 += generateBefore(sampleKeys[i]);
}
const beforeMs = performance.now() - t;

t = performance.now();
for (let r = 0; r < rounds; r++) {
  for (let i = 0; i < sampleKeys.length; i++) s2 += generateAfter(sampleKeys[i]);
}
const afterMs = performance.now() - t;

if (s1 !== s2) throw new Error(`Checksum mismatch: ${s1} !== ${s2}`);
console.log(`Node ${process.version} — calculateSlot (${rounds * sampleKeys.length} calls, checksum=${s1})`);
console.log(`  before (toUTF8Array): ${beforeMs.toFixed(2)} ms`);
console.log(`  after  (zero-alloc):  ${afterMs.toFixed(2)} ms`);
console.log(`  speedup:              ${(beforeMs / afterMs).toFixed(2)}x`);
