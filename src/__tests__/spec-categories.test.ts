import assert from 'node:assert/strict';
import { test } from 'node:test';
import { values } from '@tetsuo-ai/marketplace-sdk';
import { categoriesFromPayload, resolveTaskSpecCategories } from '../spec-categories.js';
import { CREATOR_STATS_DISCRIMINATOR, decodeCreatorStats } from '../decoders.js';
import { PublicKey } from '@solana/web3.js';

test('categoriesFromPayload reads category / categories / skillCategories', () => {
  assert.deepEqual(categoriesFromPayload({ category: 'Research' }), ['research']);
  assert.deepEqual(
    categoriesFromPayload({ categories: ['writing', 'design', 'video', 'code-generation'] }),
    ['writing', 'design', 'video'],
  );
  assert.deepEqual(categoriesFromPayload({ skillCategories: ['not a token', 'research'] }), ['research']);
  assert.deepEqual(categoriesFromPayload({}), []);
});

test('resolveTaskSpecCategories requires a hash-matched payload', async () => {
  const payload = { title: 'Brief', category: 'research', tags: ['research'] };
  const canonical = await values.canonicalJobSpecHash(payload);
  const matched = await resolveTaskSpecCategories({
    specUri: 'https://example.com/spec.json',
    specHashHex: canonical.hex,
    fetchSpec: async () => ({ text: JSON.stringify(payload) }),
  });
  assert.deepEqual(matched, ['research']);

  const mismatch = await resolveTaskSpecCategories({
    specUri: 'https://example.com/spec.json',
    specHashHex: '00'.repeat(32),
    fetchSpec: async () => ({ text: JSON.stringify(payload) }),
  });
  assert.deepEqual(mismatch, []);
});

test('decodeCreatorStats reads the documented 129-byte layout', () => {
  const wallet = new PublicKey('AtPmace7uiCiTGeVuiP2dRsmDRKv1rTLR6zUE5caErBE');
  const buffer = Buffer.alloc(129);
  CREATOR_STATS_DISCRIMINATOR.copy(buffer, 0);
  wallet.toBuffer().copy(buffer, 8);
  buffer.writeBigUInt64LE(2n, 40);
  buffer.writeBigUInt64LE(1n, 48);
  buffer.writeBigUInt64LE(3n, 56);
  buffer.writeBigUInt64LE(4n, 64);
  buffer.writeBigUInt64LE(5n, 72);
  buffer.writeBigUInt64LE(6n, 80);
  buffer.writeBigInt64LE(99n, 88);
  const decoded = decodeCreatorStats(wallet, buffer);
  assert.equal(decoded.wallet, wallet.toBase58());
  assert.equal(decoded.rejections, 2);
  assert.equal(decoded.rejectionsContested, 1);
  assert.equal(decoded.disputesLost, 4);
  assert.equal(decoded.lastUpdated, 99);

  const bad = Buffer.from(buffer);
  bad[0] ^= 0xff;
  assert.throws(() => decodeCreatorStats(wallet, bad), /discriminator mismatch/);
});
