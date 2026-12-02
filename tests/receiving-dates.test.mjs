import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveReceivingEntryDate } from '../shared/receiving-dates.mjs';

test('corrige dia e mês invertidos quando a data original antecede o recebimento', () => {
  assert.deepEqual(resolveReceivingEntryDate('2026-01-12', '2026-12-01'), {
    date: '2026-12-01', corrected: true, invalid: false,
  });
});

test('mantém datas válidas posteriores ou iguais ao recebimento', () => {
  assert.deepEqual(resolveReceivingEntryDate('2026-12-02', '2026-12-01'), {
    date: '2026-12-02', corrected: false, invalid: false,
  });
  assert.deepEqual(resolveReceivingEntryDate('2026-12-01', '2026-12-01'), {
    date: '2026-12-01', corrected: false, invalid: false,
  });
});

test('não inventa correção quando a data anterior não pode ser invertida com segurança', () => {
  assert.deepEqual(resolveReceivingEntryDate('2026-01-25', '2026-12-01'), {
    date: null, corrected: false, invalid: true,
  });
  assert.equal(resolveReceivingEntryDate('2026-02-30', '2026-03-01').invalid, true);
});
