import { strict as assert } from 'node:assert';
import READWRITE from './READWRITE';
import COMMANDS from './index';
import { parseArgs } from './generic-transformers';

describe('READWRITE', () => {
  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(READWRITE),
      ['READWRITE']
    );
  });

  it('is registered in the command registry', () => {
    assert.equal(COMMANDS.READWRITE, READWRITE);
    assert.equal(COMMANDS.readwrite, READWRITE);
  });
});
