// A deposit is credited only once it is buried to btc.min_conf on Bitcoin's
// active chain AND Sequentia's Bitcoin anchor covers its block. An unconfirmed
// deposit is never covered; deeper burial and credited-deposit reorg checks
// (rather than assuming a reorg erases a Sequentia credit) protect against
// Bitcoin double-spends.
import test from 'node:test';
import assert from 'node:assert/strict';
import { anchorCovers } from '../bridge.mjs';

const view = (anchorHeight, tip) => ({ ok: true, anchorHeight, tip });

test('an unconfirmed deposit is never covered', () => {
  assert.equal(anchorCovers(view(1000, 1000), { confirmations: 0 }), false);
});

test('covered once the anchor reaches the deposit block', () => {
  // tip 1000, 1 confirmation: the deposit is in block 1000.
  assert.equal(anchorCovers(view(999, 1000), { confirmations: 1 }), false);
  assert.equal(anchorCovers(view(1000, 1000), { confirmations: 1 }), true);
  // deeper deposits are covered by a lagging anchor
  assert.equal(anchorCovers(view(995, 1000), { confirmations: 6 }), true);
});

test('an unreadable or unhealthy anchor never credits', () => {
  assert.equal(anchorCovers({ ok: false, reason: 'rpc down' }, { confirmations: 50 }), false);
  assert.equal(anchorCovers(null, { confirmations: 50 }), false);
});
