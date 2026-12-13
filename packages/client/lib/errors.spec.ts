import { strict as assert } from 'node:assert';
import { SocketTimeoutError } from './errors';

describe('SocketTimeoutError', () => {
  it('should report the timeout without duplicating the word "timeout"', () => {
    const error = new SocketTimeoutError(200);
    assert.equal(
      error.message,
      "Socket timeout. Expecting data, but didn't receive any in 200ms."
    );
  });
});