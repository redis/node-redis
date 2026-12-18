import { strict as assert } from 'node:assert';
import PUBSUB_CHANNELS from './PUBSUB_CHANNELS';
import PUBSUB_SHARDCHANNELS from './PUBSUB_SHARDCHANNELS';
import { parseArgs } from './generic-transformers';

describe('PUBSUB CHANNELS / SHARDCHANNELS empty pattern', () => {
  it('PUBSUB CHANNELS sends an empty pattern', () => {
    assert.deepEqual(parseArgs(PUBSUB_CHANNELS, ''), ['PUBSUB', 'CHANNELS', '']);
  });

  it('PUBSUB SHARDCHANNELS sends an empty pattern', () => {
    assert.deepEqual(parseArgs(PUBSUB_SHARDCHANNELS, ''), ['PUBSUB', 'SHARDCHANNELS', '']);
  });
});
