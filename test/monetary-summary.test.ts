import assert from 'node:assert/strict'
import { test } from 'node:test'
import { status } from '@grpc/grpc-js'
import { summaryAmounts } from '../src/finance/indicators.service'

test('summary keeps exact differences above the JavaScript safe integer boundary', () => {
  const totals = summaryAmounts('9007199254740993', '1', '9007199254740993', '9007199254740992')
  assert.equal(totals.freeBalance, '9007199254740992')
  assert.equal(totals.net, '1')
})

test('summary rejects an amount that cannot be represented on the int64 wire', () => {
  assert.throws(() => summaryAmounts('-9223372036854775808', '1', '0', '0'),
    (error: unknown) => (error as { getError(): { code: number } }).getError().code === status.FAILED_PRECONDITION)
})
