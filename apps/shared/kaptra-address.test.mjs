// node apps/shared/kaptra-address.test.mjs — address checks used before a transfer is signed
import assert from 'node:assert/strict';
globalThis.document = { documentElement: { lang: 'en' } };
globalThis.window = globalThis;
await import(new URL('./kaptra-address.js', import.meta.url));
const K = window.KaptraAddress;

assert.equal(K._keccak256([]), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
const ok = async (n, a) => assert.equal(await K.check(n, a), null, `${n} ${a}`);
const bad = async (n, a) => assert.notEqual(await K.check(n, a), null, `${n} ${a}`);

const kptr = 'kptr1r23clxd5mzfsh79vn6pg0kaytjeq8w4u85uvs8';
await ok('kaptra', kptr);
await ok('kaptra', kptr.toUpperCase());
await bad('kaptra', kptr.slice(0, 20) + 'q' + kptr.slice(21)); // one letter wrong
await bad('kaptra', kptr.slice(0, 20) + kptr.slice(21)); // one letter missing
await bad('kaptra', 'kptrvaloper1r23clxd5mzfsh79vn6pg0kaytjeq8w4um0senv');
await bad('kaptra', 'cosmos1r23clxd5mzfsh79vn6pg0kaytjeq8w4u85uvs8');
await bad('kaptra', '');

await ok('trc20', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t');
await bad('trc20', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u');
await bad('trc20', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6');

await ok('base', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'); // EIP-55
await ok('bep20', '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359');
await ok('base', '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'); // lower case: no checksum to check
await bad('base', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD');
await bad('base', '0x' + '0'.repeat(40));
await bad('base', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAe');

await ok('polygon', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed');
await ok('erc20', '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359');
await bad('erc20', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD'); // one letter in the wrong case
await bad('polygon', '0x' + '0'.repeat(40));
await bad('erc20', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t');

await ok('sol', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
await bad('sol', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v0');
console.log('kaptra-address: all checks passed');
