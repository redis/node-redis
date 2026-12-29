import assert from 'node:assert';
import RedisCommandsQueue, { pickBatchOptions } from './commands-queue';
import {
  AbortError,
  AbortReadError,
  CommandTimeoutDuringMaintenanceError,
  CommandTimeoutReadDuringMaintenanceError,
  DisconnectsClientError,
  SocketTimeoutDuringMaintenanceError,
  TimeoutError,
  TimeoutReadError
} from '../errors';
import { PUBSUB_TYPE } from './pub-sub';
import { useFakeTimers } from 'sinon';

describe('RedisCommandsQueue', () => {
  function createQueue() {
    return new RedisCommandsQueue(3, null, () => {}, 'test-client');
  }

  function wait(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  describe('hasCapacity', () => {
    it('always has capacity when no max length is configured', () => {
      const queue = createQueue();
      queue.addCommand(['PING']);
      assert.equal(queue.hasCapacity(1_000_000), true);
    });

    it('counts queued commands against the max length', () => {
      const queue = new RedisCommandsQueue(3, 3, () => {}, 'test-client');
      queue.addCommand(['PING']);
      assert.equal(queue.hasCapacity(2), true);
      assert.equal(queue.hasCapacity(3), false);
    });
  });

  describe('extractAllCommands', () => {
    it('returns and removes every queued command, not just the first one', () => {
      const queue = createQueue();
      for (let i = 0; i < 5; i++) {
        queue.addCommand([`CMD${i}`]).catch(() => {});
      }

      const extracted = queue.extractAllCommands();

      assert.strictEqual(extracted.length, 5);
      assert.deepStrictEqual(
        extracted.map(command => command.args?.[0]),
        ['CMD0', 'CMD1', 'CMD2', 'CMD3', 'CMD4'],
      );
      assert.strictEqual(queue.extractAllCommands().length, 0);
    });
  });

  describe('chainInExecution', () => {
    it('is undefined before anything is written, and matches a chain once part of it is sent', () => {
      const queue = createQueue();
      const chainId = Symbol('MULTI Chain');

      assert.strictEqual(queue.chainInExecution, undefined);

      queue.addCommand(['MULTI'], { chainId }).catch(() => {});
      queue.addCommand(['SET', 'k', 'v'], { chainId }).catch(() => {});
      queue.addCommand(['EXEC'], { chainId }).catch(() => {});

      // Nothing sent yet - the whole chain is still just sitting in #toWrite.
      assert.strictEqual(queue.chainInExecution, undefined);

      const writer = queue.commandsToWrite();
      writer.next(); // "sends" MULTI
      writer.next(); // "sends" SET

      // Two of the three commands are now in #waitingForReply (out of view);
      // chainInExecution should point at this chain, and the one command
      // still in #toWrite (EXEC) should carry a matching chainId - that's
      // the tail-of-an-in-flight-chain signal cluster-slots.ts relies on.
      assert.strictEqual(queue.chainInExecution, chainId);

      const remaining = queue.extractAllCommands();
      assert.strictEqual(remaining.length, 1);
      assert.strictEqual(remaining[0].chainId, queue.chainInExecution);
    });

    it('leaves a finished chain with no queued tail to relocate', () => {
      const queue = createQueue();
      const chainId = Symbol('MULTI Chain');

      queue.addCommand(['MULTI'], { chainId }).catch(() => {});
      queue.addCommand(['EXEC'], { chainId }).catch(() => {});

      const writer = queue.commandsToWrite();
      writer.next(); // "sends" MULTI
      writer.next(); // "sends" EXEC - whole chain is now in #waitingForReply

      // The whole chain was sent, so nothing of it remains in #toWrite -
      // extractAllCommands has nothing left to (mis)classify as its tail.
      assert.strictEqual(queue.chainInExecution, chainId);
      assert.strictEqual(queue.extractAllCommands().length, 0);
    });
  });

  describe('waitForInflightCommandsToComplete', () => {
    it('resolves false when there is nothing in flight', async () => {
      const queue = createQueue();
      assert.strictEqual(
        await queue.waitForInflightCommandsToComplete({ timeoutMs: 10, flushOnTimeout: true }),
        false
      );
    });

    it('resolves false when the in-flight commands complete within the timeout', async () => {
      const queue = createQueue();
      const reply = queue.addCommand(['GET', 'a']);
      queue.commandsToWrite().next(); // "sends" GET a

      const settled = queue.waitForInflightCommandsToComplete({ timeoutMs: 100, flushOnTimeout: true });
      queue.decoder.write(Buffer.from('$1\r\n1\r\n'));

      assert.strictEqual(await settled, false);
      assert.strictEqual(await reply, '1');
    });

    it('resolves true when the timeout flushes pending commands (#3635)', async () => {
      // The caller must know the flush happened: the server may still send the
      // replies for the flushed commands, and with RESP pairing being
      // positional they would resolve whatever is sent on the socket next, so
      // the connection cannot be kept as is.
      const queue = createQueue();
      const reply = queue.addCommand(['GET', 'a']);
      queue.commandsToWrite().next(); // "sends" GET a

      assert.strictEqual(
        await queue.waitForInflightCommandsToComplete({ timeoutMs: 10, flushOnTimeout: true }),
        true
      );
      await assert.rejects(reply, TimeoutReadError);
    });

    it('resolves false on timeout when flushOnTimeout is not set', async () => {
      const queue = createQueue();
      queue.addCommand(['GET', 'a']).catch(() => {});
      queue.commandsToWrite().next();

      assert.strictEqual(
        await queue.waitForInflightCommandsToComplete({ timeoutMs: 10 }),
        false
      );
    });
  });

  describe('extractCommandsForSlots', () => {
    it('leaves the queued tail of an in-flight chain and everything after it in place', () => {
      const queue = createQueue();
      const chainId = Symbol('MULTI Chain');

      queue.addCommand(['MULTI'], { chainId, slotNumber: 1 }).catch(() => {});
      queue.addCommand(['SET', 'k', 'v'], { chainId, slotNumber: 1 }).catch(() => {});
      queue.addCommand(['EXEC'], { chainId, slotNumber: 1 }).catch(() => {});
      // Queued after the chain, on the same connection. If this were
      // relocated to another node while the transaction is still pending
      // here, it could run before the transaction completes - reading 'k'
      // before SET applies, even though it was queued after EXEC.
      queue.addCommand(['GET', 'k'], { slotNumber: 1 }).catch(() => {});

      const writer = queue.commandsToWrite();
      writer.next(); // "sends" MULTI - SET, EXEC and GET are still queued behind it

      const extracted = queue.extractCommandsForSlots(new Set([1]));

      // Nothing is extracted: reaching the in-flight chain's tail stops the
      // scan entirely, so GET stays behind it in queue order too.
      assert.deepStrictEqual(extracted, []);
      assert.strictEqual(queue.pendingCount, 4);
    });

    it('is unaffected by an already-fully-sent chain', () => {
      const queue = createQueue();
      const chainId = Symbol('MULTI Chain');

      queue.addCommand(['MULTI'], { chainId, slotNumber: 1 }).catch(() => {});
      queue.addCommand(['EXEC'], { chainId, slotNumber: 1 }).catch(() => {});
      queue.addCommand(['GET', 'k'], { slotNumber: 1 }).catch(() => {});

      const writer = queue.commandsToWrite();
      writer.next(); // "sends" MULTI
      writer.next(); // "sends" EXEC - the whole chain is now in #waitingForReply

      const extracted = queue.extractCommandsForSlots(new Set([1]));

      // chainInExecution still points at this chain (nothing has been sent
      // since), but none of its commands remain in #toWrite to (mis)match -
      // the trailing GET is extracted normally.
      assert.strictEqual(queue.chainInExecution, chainId);
      assert.deepStrictEqual(
        extracted.map(command => command.args?.[0]),
        ['GET'],
      );
    });

    it('extracts a second, fully-queued chain atomically without mistaking it for the in-flight chain\'s tail', () => {
      const queue = createQueue();
      const chainA = Symbol('Chain A (in-flight, different slot)');
      const chainB = Symbol('Chain B (fully queued, migrating slot)');

      // Chain A is in flight on a slot that isn't migrating - its queued
      // tail (SET, EXEC) carries a chainId that will equal chainInExecution.
      queue.addCommand(['MULTI'], { chainId: chainA, slotNumber: 5 }).catch(() => {});
      queue.addCommand(['SET', 'a', '1'], { chainId: chainA, slotNumber: 5 }).catch(() => {});
      queue.addCommand(['EXEC'], { chainId: chainA, slotNumber: 5 }).catch(() => {});

      // Chain B is queued entirely behind chain A, on the slot that IS
      // migrating. None of its commands have been sent, so none of them
      // carry chainInExecution's id - it's a distinct chain, not a
      // continuation of chain A's tail.
      queue.addCommand(['MULTI'], { chainId: chainB, slotNumber: 1 }).catch(() => {});
      queue.addCommand(['SET', 'b', '2'], { chainId: chainB, slotNumber: 1 }).catch(() => {});
      queue.addCommand(['EXEC'], { chainId: chainB, slotNumber: 1 }).catch(() => {});

      const writer = queue.commandsToWrite();
      writer.next(); // "sends" chain A's MULTI - chainInExecution now points at chain A

      const extracted = queue.extractCommandsForSlots(new Set([1]));

      // Chain A's tail lives on slot 5, so it's skipped over (not in the
      // migrating slot set) without ever triggering the in-flight-tail
      // guard. Chain B, entirely on slot 1, is then extracted as a whole -
      // its distinct chainId never matches chainInExecution, so it's never
      // mistaken for chain A's tail and relocates atomically, in order.
      assert.deepStrictEqual(
        extracted.map(command => command.args?.[0]),
        ['MULTI', 'SET', 'EXEC'],
      );
      assert.ok(extracted.every(command => command.chainId === chainB));

      // Chain A's tail stays behind, untouched, on its own slot.
      const remaining = queue.extractAllCommands();
      assert.deepStrictEqual(
        remaining.map(command => command.args?.[0]),
        ['SET', 'EXEC'],
      );
    });
  });

  describe('asap inside a partly written chain', () => {
    function queuedCommandNames(queue: RedisCommandsQueue) {
      return queue.extractAllCommands().map(command => String(command.args?.[0]));
    }

    function addChainAndWriteHead(queue: RedisCommandsQueue, written: number) {
      const chainId = Symbol('MULTI Chain');
      for (const name of ['MULTI', 'SET', 'SET2', 'EXEC']) {
        queue.addCommand([name], { chainId }).catch(() => {});
      }

      const writer = queue.commandsToWrite();
      for (let i = 0; i < written; i++) {
        writer.next();
      }
      return chainId;
    }

    it('queues an asap command after the unwritten tail of the chain', () => {
      const queue = createQueue();
      addChainAndWriteHead(queue, 2);

      queue.addCommand(['PING'], { asap: true }).catch(() => {});

      assert.deepStrictEqual(queuedCommandNames(queue), ['SET2', 'EXEC', 'PING']);
    });

    it('keeps the reverse order for repeated asap commands', () => {
      const queue = createQueue();
      addChainAndWriteHead(queue, 1);

      queue.addCommand(['PING1'], { asap: true }).catch(() => {});
      queue.addCommand(['PING2'], { asap: true }).catch(() => {});

      assert.deepStrictEqual(
        queuedCommandNames(queue),
        ['SET', 'SET2', 'EXEC', 'PING2', 'PING1']
      );
    });

    it('does not leave the chain tail waiting for a reply behind an asap command', () => {
      const queue = createQueue();
      addChainAndWriteHead(queue, 2);
      queue.addCommand(['PING'], { asap: true }).catch(() => {});

      const written = [...queue.commandsToWrite()].map(encoded => encoded.join(''));

      assert.ok(written[0].includes('SET2'));
      assert.ok(written[1].includes('EXEC'));
      assert.ok(written[2].includes('PING'));
    });

    it('still queues asap at the head when the chain is fully written', () => {
      const queue = createQueue();
      addChainAndWriteHead(queue, 4);
      queue.addCommand(['LATER']).catch(() => {});

      queue.addCommand(['PING'], { asap: true }).catch(() => {});

      assert.deepStrictEqual(queuedCommandNames(queue), ['PING', 'LATER']);
    });

    it('still queues asap at the head when the head is not part of the chain', () => {
      const queue = createQueue();
      addChainAndWriteHead(queue, 4);
      queue.addCommand(['LATER']).catch(() => {});
      queue.addCommand(['PING1'], { asap: true }).catch(() => {});
      queue.addCommand(['PING2'], { asap: true }).catch(() => {});

      assert.deepStrictEqual(queuedCommandNames(queue), ['PING2', 'PING1', 'LATER']);
    });

    it('applies to asap MONITOR', () => {
      const queue = createQueue();
      addChainAndWriteHead(queue, 2);

      queue.monitor(() => {}, { asap: true }).catch(() => {});

      assert.deepStrictEqual(queuedCommandNames(queue), ['SET2', 'EXEC', 'MONITOR']);
    });

    it('applies to asap pub/sub commands', () => {
      const queue = createQueue();
      queue.extendPubSubListeners(
        PUBSUB_TYPE.CHANNELS,
        new Map([['channel', { unsubscribing: false, buffers: new Set(), strings: new Set([() => {}]) }]])
      )?.catch(() => {});
      Array.from(queue.commandsToWrite());
      addChainAndWriteHead(queue, 2);

      queue.resubscribe()?.catch(() => {});

      assert.deepStrictEqual(queuedCommandNames(queue), ['SET2', 'EXEC', 'subscribe']);
    });

    it('applies to commands prepended from another queue, keeping their order', () => {
      const queue = createQueue();
      addChainAndWriteHead(queue, 2);
      const source = createQueue();
      source.addCommand(['A']).catch(() => {});
      source.addCommand(['B']).catch(() => {});

      queue.prependCommandsToWrite(source.extractAllCommands());

      assert.deepStrictEqual(queuedCommandNames(queue), ['SET2', 'EXEC', 'A', 'B']);
    });
  });

  describe('addCommand', () => {
    it('does not keep a command if timeout listener setup fails', async () => {
      const queue = createQueue();

      const promise = queue.addCommand(['CMD'], { timeout: -1 });

      await assert.rejects(promise, RangeError);
      assert.strictEqual(queue.extractAllCommands().length, 0);
    });

    it('names the timeout when a queued command times out', async () => {
      const queue = createQueue();

      await assert.rejects(
        queue.addCommand(['GET', 'k'], { timeout: 10 }),
        (err: Error) => err instanceof TimeoutError && /10ms/.test(err.message)
      );
    });
  });

  describe('timeout', () => {
    function track(promise: Promise<unknown>) {
      const state: { status: 'pending' | 'resolved' | 'rejected', value?: unknown, error?: Error } = { status: 'pending' };
      promise.then(
        value => Object.assign(state, { status: 'resolved', value }),
        error => Object.assign(state, { status: 'rejected', error })
      );
      return state;
    }

    function drain(queue: RedisCommandsQueue) {
      return [...queue.commandsToWrite()].map(chunks => chunks.join('')).join('');
    }

    function assertRejected(state: ReturnType<typeof track>, type: new (...args: never[]) => Error) {
      assert.strictEqual(state.status, 'rejected');
      assert.strictEqual(state.error?.constructor, type);
    }

    const GET_B = '*2\r\n$3\r\nGET\r\n$1\r\nb\r\n';

    it('rejects a command that is not written in time, and never writes it', async () => {
      const queue = createQueue();
      const a = track(queue.addCommand(['GET', 'a'], { timeout: 20 }));

      await wait(40);
      assertRejected(a, TimeoutError);
      assert.strictEqual(drain(queue), '');
    });

    it('stops the deadline timers once no command is left', () => {
      const clock = useFakeTimers();
      try {
        const queue = createQueue();
        queue.addCommand(['GET', 'a'], { timeout: 1000 });
        queue.clearDeadlinesIfEmpty();
        assert.strictEqual(clock.countTimers(), 1);

        drain(queue);
        queue.decoder.write(Buffer.from('$1\r\n1\r\n'));
        // The timer outlives the timeout it was armed for.
        assert.strictEqual(clock.countTimers(), 1);
        queue.clearDeadlinesIfEmpty();
        assert.strictEqual(clock.countTimers(), 0);
      } finally {
        clock.uninstall();
      }
    });

    it('stops once the command is written', async () => {
      const queue = createQueue();
      const a = track(queue.addCommand(['GET', 'a'], { timeout: 20 }));
      drain(queue);

      await wait(40);
      assert.strictEqual(a.status, 'pending');
      queue.decoder.write(Buffer.from('$1\r\n1\r\n'));
      await wait(0);
      assert.deepStrictEqual(a, { status: 'resolved', value: '1' });
    });

    it('times out each timeout value in its own order', async () => {
      const queue = createQueue();
      const a = track(queue.addCommand(['GET', 'a'], { timeout: 80 }));
      const b = track(queue.addCommand(['GET', 'b'], { timeout: 20 }));
      const c = track(queue.addCommand(['GET', 'c'], { timeout: 80 }));
      const d = track(queue.addCommand(['GET', 'd'], { timeout: 20 }));

      await wait(50);
      assertRejected(b, TimeoutError);
      assertRejected(d, TimeoutError);
      assert.strictEqual(a.status, 'pending');
      assert.strictEqual(c.status, 'pending');

      await wait(60);
      assertRejected(a, TimeoutError);
      assertRejected(c, TimeoutError);
      assert.strictEqual(drain(queue), '');
    });

    it('times out a command queued behind commands that were written', async () => {
      const queue = createQueue();
      const a = track(queue.addCommand(['GET', 'a'], { timeout: 30 }));
      drain(queue);
      const b = track(queue.addCommand(['GET', 'b'], { timeout: 30 }));

      await wait(60);
      assert.strictEqual(a.status, 'pending');
      assertRejected(b, TimeoutError);
      assert.strictEqual(drain(queue), '');
    });

    it('times out again after every deadline passed', async () => {
      const queue = createQueue();
      const a = track(queue.addCommand(['GET', 'a'], { timeout: 20 }));
      await wait(40);
      assertRejected(a, TimeoutError);

      const b = track(queue.addCommand(['GET', 'b'], { timeout: 20 }));
      await wait(40);
      assertRejected(b, TimeoutError);
      assert.strictEqual(drain(queue), '');
    });

    it('times out a new command after flushAll', async () => {
      const queue = createQueue();
      const a = track(queue.addCommand(['GET', 'a'], { timeout: 20 }));
      queue.flushAll(new Error('closed'));
      const b = track(queue.addCommand(['GET', 'b'], { timeout: 20 }));

      await wait(40);
      assert.strictEqual(a.error?.message, 'closed');
      assertRejected(b, TimeoutError);
    });

    it('keeps the queue whole when a command with a timeout fails to encode', async () => {
      const queue = createQueue();
      const a = track(queue.addCommand(['GET', {} as never], { timeout: 20 }));
      drain(queue);
      await wait(0);
      const encodeError = a.error;
      assert.ok(encodeError !== undefined && !(encodeError instanceof TimeoutError));

      const b = track(queue.addCommand(['GET', 'b'], { timeout: 60 }));
      await wait(40);
      assert.strictEqual(a.error, encodeError);
      assert.strictEqual(b.status, 'pending');
      assert.strictEqual(drain(queue), GET_B);
    });

    it('ignores the old deadline after a maintenance relax to the same value', async () => {
      const queue = createQueue();
      const a = track(queue.addCommand(['GET', 'a'], { timeout: 40 }));
      await wait(20);
      queue.setMaintenanceCommandTimeout(40);

      await wait(35);
      assert.strictEqual(a.status, 'pending');
      await wait(40);
      assertRejected(a, CommandTimeoutDuringMaintenanceError);
    });

    it('keeps the older deadline of a command moved from another queue', async () => {
      const source = createQueue();
      const destination = createQueue();
      const a = track(source.addCommand(['GET', 'a'], { timeout: 60 }));
      await wait(30);
      const b = track(destination.addCommand(['GET', 'b'], { timeout: 60 }));
      destination.prependCommandsToWrite(source.extractAllCommands());

      await wait(45);
      assertRejected(a, TimeoutError);
      assert.strictEqual(b.status, 'pending');
      assert.strictEqual(drain(source), '');
      assert.strictEqual(drain(destination), GET_B);
    });
  });

  describe('waitForInflightCommandsToComplete', () => {
    it('rejects written commands with TimeoutReadError when it flushes on timeout', async () => {
      const queue = createQueue();
      const written = queue.addCommand(['INCR', 'key']);
      written.catch(() => {});
      Array.from(queue.commandsToWrite());

      await queue.waitForInflightCommandsToComplete({ timeoutMs: 10, flushOnTimeout: true });

      await assert.rejects(written, err => {
        assert.strictEqual(err.constructor, TimeoutReadError);
        assert.strictEqual(err instanceof TimeoutError, false);
        return true;
      });
    });
  });

  describe('rejectCommands', () => {
    // Mirrors cluster-slots.ts's full-node-loss path: extractAllCommands()
    // drains everything, then rejects it when no destination client exists.
    it('rejects a command extracted via extractAllCommands when there is no destination', async () => {
      const source = createQueue();
      const promise = source.addCommand(['CMD'], { timeout: 1000 });
      promise.catch(() => {});

      const [command] = source.extractAllCommands();
      source.rejectCommands([command], sent => new DisconnectsClientError(sent));

      await assert.rejects(promise, DisconnectsClientError);
      assert.strictEqual(source.extractAllCommands().length, 0);
    });

    // Mirrors cluster-slots.ts's partial-slot-migration path:
    // extractCommandsForSlots() pulls out only the moving slots, then rejects
    // them when no destination client exists, leaving the rest queued.
    it('rejects a command extracted via extractCommandsForSlots when there is no destination', async () => {
      const source = createQueue();
      const promise = source.addCommand(['CMD'], { slotNumber: 1, timeout: 1000 });
      promise.catch(() => {});
      source.addCommand(['KEEP'], { slotNumber: 2 });

      const [command] = source.extractCommandsForSlots(new Set([1]));
      source.rejectCommands([command], sent => new DisconnectsClientError(sent));

      await assert.rejects(promise, DisconnectsClientError);
      assert.strictEqual(source.extractAllCommands().length, 1);
    });
  });

  describe('full node loss (in-flight chain)', () => {
    // Mirrors cluster-slots.ts's full-node-loss path: extractAllCommands()
    // pulls the in-flight chain's queued tail out of #toWrite and rejects it
    // explicitly, then the source client is destroyed, which calls
    // flushAll() and rejects whatever's left in #waitingForReply - the
    // chain's already-sent head. Both halves need to reject; otherwise the
    // transaction half-commits: the server already applied the head against
    // a connection this client is abandoning, while the tail is rejected as
    // never sent.
    it('rejects the already-sent head of an in-flight chain along with its queued tail', async () => {
      const queue = createQueue();
      const chainId = Symbol('MULTI Chain');

      const multiPromise = queue.addCommand(['MULTI'], { chainId });
      const setPromise = queue.addCommand(['SET', 'k', 'v'], { chainId });
      const execPromise = queue.addCommand(['EXEC'], { chainId });
      [multiPromise, setPromise, execPromise].forEach(promise => promise.catch(() => {}));

      const writer = queue.commandsToWrite();
      writer.next(); // "sends" MULTI - now in #waitingForReply
      writer.next(); // "sends" SET - now in #waitingForReply

      // EXEC is still the queued tail in #toWrite.
      const remaining = queue.extractAllCommands();
      assert.strictEqual(remaining.length, 1);
      assert.strictEqual(remaining[0].chainId, queue.chainInExecution);

      // cluster-slots.ts rejects the queued tail explicitly, since it can't
      // be safely relocated to another node...
      queue.rejectCommands(remaining, sent => new DisconnectsClientError(sent));

      // ...then destroy()'s call to flushAll() rejects whatever's left in
      // #waitingForReply - the already-sent MULTI and SET.
      queue.flushAll(sent => new DisconnectsClientError(sent));

      await Promise.all([
        assert.rejects(multiPromise, DisconnectsClientError),
        assert.rejects(setPromise, DisconnectsClientError),
        assert.rejects(execPromise, DisconnectsClientError),
      ]);
    });
  });

  describe('DisconnectsClientError sent', () => {
    const disconnects = (sent: boolean) => new DisconnectsClientError(sent);

    async function sentOf(promise: Promise<unknown>) {
      const err = await promise.then(
        () => assert.fail('expected a rejection'),
        (err: unknown) => err
      );
      assert.ok(err instanceof DisconnectsClientError);
      return err.sent;
    }

    function addMulti(queue: RedisCommandsQueue, chainId = Symbol('MULTI Chain')) {
      return queue.addBatch(
        [{ args: ['MULTI'] }, { args: ['SET', 'k', 'v'] }, { args: ['EXEC'] }],
        { chainId }
      );
    }

    it('flushAll marks written commands as sent and queued commands as not sent', async () => {
      const queue = createQueue();
      const written = queue.addCommand(['PING']);
      const queued = queue.addCommand(['PING']);
      queue.commandsToWrite().next();

      queue.flushAll(disconnects);

      assert.deepStrictEqual(await Promise.all([sentOf(written), sentOf(queued)]), [true, false]);
    });

    it('flushAll marks every command of a partly written chain as sent', async () => {
      const queue = createQueue();
      const chain = addMulti(queue);
      const after = queue.addCommand(['PING']);
      queue.commandsToWrite().next();

      queue.flushAll(disconnects);

      assert.deepStrictEqual(await Promise.all([...chain, after].map(sentOf)), [true, true, true, false]);
    });

    it('flushAll marks a batch as not sent when none of it was written', async () => {
      const queue = createQueue();
      const batch = addMulti(queue);

      queue.flushAll(disconnects);

      assert.deepStrictEqual(await Promise.all(batch.map(sentOf)), [false, false, false]);
    });

    it('flushAll marks a command as not sent when only the ASKING ahead of it was written', async () => {
      const queue = createQueue();
      const chainId = Symbol('asking chain');
      const asking = queue.addCommand(['ASKING'], { chainId });
      const command = queue.addCommand(['SET', 'k', 'v'], { chainId });
      queue.commandsToWrite().next();

      queue.flushAll(disconnects);

      assert.deepStrictEqual(await Promise.all([sentOf(asking), sentOf(command)]), [true, false]);
    });

    it('flushAll marks a MULTI as not sent when only the ASKING ahead of it was written', async () => {
      const queue = createQueue();
      const chainId = Symbol('asking chain');
      const asking = queue.addCommand(['ASKING'], { chainId });
      const batch = addMulti(queue, chainId);
      queue.commandsToWrite().next();

      queue.flushAll(disconnects);

      assert.deepStrictEqual(await Promise.all([asking, ...batch].map(sentOf)), [true, false, false, false]);
    });

    it('rejectCommands marks the extracted tail of a partly written chain as sent', async () => {
      const queue = createQueue();
      const chain = addMulti(queue);
      const after = queue.addCommand(['PING']);
      queue.commandsToWrite().next();

      queue.rejectCommands(queue.extractAllCommands(), disconnects);
      queue.flushAll(disconnects);

      assert.deepStrictEqual(await Promise.all([...chain, after].map(sentOf)), [true, true, true, false]);
    });
  });

  describe('prependCommandsToWrite', () => {

    it('merges the moved deadlines with older ones, and times out each in deadline order', async () => {
      const source = createQueue();
      const destination = createQueue();
      const order: string[] = [];
      const add = (queue: RedisCommandsQueue, name: string) =>
        queue.addCommand(['GET', name], { timeout: 30 }).catch(() => order.push(name));
      add(destination, 'd1');
      add(source, 's1');
      await wait(5);
      add(destination, 'd2');
      add(source, 's2');
      await wait(5);
      add(source, 's3');

      destination.prependCommandsToWrite(source.extractAllCommands());
      await wait(60);
      assert.deepStrictEqual(order, ['d1', 's1', 'd2', 's2', 's3']);
    });

    it('rebinds an abort listener so it removes the command from its new queue', async () => {
      const source = createQueue();
      const destination = createQueue();
      const controller = new AbortController();

      const promise = source.addCommand(['CMD'], { abortSignal: controller.signal });
      promise.catch(() => {});

      const [command] = source.extractAllCommands();
      destination.prependCommandsToWrite([command]);

      controller.abort();
      await assert.rejects(promise, AbortError);

      assert.strictEqual(destination.extractAllCommands().length, 0);
    });

    it('does not keep a command if its abort signal fired before prepend', async () => {
      const source = createQueue();
      const destination = createQueue();
      const controller = new AbortController();

      const promise = source.addCommand(['CMD'], {
        abortSignal: controller.signal,
        slotNumber: 1,
      });
      promise.catch(() => {});
      source.addCommand(['KEEP'], { slotNumber: 2 });

      const [command] = source.extractCommandsForSlots(new Set([1]));
      controller.abort();
      destination.prependCommandsToWrite([command]);

      await assert.rejects(promise, AbortError);
      assert.strictEqual(source.extractAllCommands().length, 1);
      assert.strictEqual(destination.extractAllCommands().length, 0);
    });

    it('rebinds a timeout listener so it removes the command from its new queue', async () => {
      const source = createQueue();
      const destination = createQueue();

      const promise = source.addCommand(['CMD'], { timeout: 10 });
      promise.catch(() => {});

      const [command] = source.extractAllCommands();
      destination.prependCommandsToWrite([command]);

      await assert.rejects(promise, TimeoutError);
      assert.strictEqual(destination.extractAllCommands().length, 0);
    });

    it('does not keep a command if its timeout fired before prepend', async () => {
      const source = createQueue();
      const destination = createQueue();

      const promise = source.addCommand(['CMD'], {
        slotNumber: 1,
        timeout: 1,
      });
      promise.catch(() => {});
      source.addCommand(['KEEP'], { slotNumber: 2 });

      const [command] = source.extractCommandsForSlots(new Set([1]));
      await wait(5);
      // Confirm the deadline already passed, so prependCommandsToWrite is
      // exercising the "reject immediately" branch below and not just moving
      // a deadline that happens to pass before the final assert.
      assert.ok(command.timerEntry!.deadline <= performance.now());
      destination.prependCommandsToWrite([command]);

      await assert.rejects(promise, TimeoutError);
      assert.strictEqual(source.extractAllCommands().length, 1);
      assert.strictEqual(destination.extractAllCommands().length, 0);
    });

    it('removes the timeout listener when abort wins after prepend', async () => {
      const source = createQueue();
      const destination = createQueue();
      const controller = new AbortController();

      const promise = source.addCommand(['CMD'], {
        abortSignal: controller.signal,
        timeout: 5,
      });
      promise.catch(() => {});
      destination.addCommand(['KEEP']);

      const [command] = source.extractAllCommands();
      destination.prependCommandsToWrite([command]);

      controller.abort();
      await assert.rejects(promise, AbortError);
      await wait(10);

      assert.strictEqual(destination.extractAllCommands().length, 1);
    });

    it('removes the abort listener when timeout already fired before prepend', async () => {
      const source = createQueue();
      const destination = createQueue();
      const controller = new AbortController();

      const promise = source.addCommand(['CMD'], {
        abortSignal: controller.signal,
        slotNumber: 1,
        timeout: 1,
      });
      promise.catch(() => {});
      source.addCommand(['KEEP'], { slotNumber: 2 });

      const [command] = source.extractCommandsForSlots(new Set([1]));
      await wait(5);
      // Confirm the deadline already passed before prepend, so the abort
      // listener removed below is the one attached at addCommand time, not a
      // listener that would have been rebound had we hit that branch.
      assert.ok(command.timerEntry!.deadline <= performance.now());

      destination.prependCommandsToWrite([command]);
      await assert.rejects(promise, TimeoutError);

      controller.abort();

      assert.strictEqual(source.extractAllCommands().length, 1);
      assert.strictEqual(destination.extractAllCommands().length, 0);
    });

    it('rebinds listeners for every command when extractAllCommands returns multiple commands', async () => {
      const source = createQueue();
      const destination = createQueue();
      const controllers = [
        new AbortController(),
        new AbortController(),
        new AbortController(),
      ];
      const settled = [false, false, false];

      const promises = controllers.map((controller, i) => {
        const promise = source.addCommand([`CMD${i}`], { abortSignal: controller.signal });
        promise.catch(() => {}).finally(() => { settled[i] = true; });
        return promise;
      });

      const commands = source.extractAllCommands();
      assert.strictEqual(commands.length, 3);
      assert.deepStrictEqual(
        commands.map(command => command.args?.[0]),
        ['CMD0', 'CMD1', 'CMD2'],
      );

      destination.prependCommandsToWrite(commands);
      assert.strictEqual(destination.pendingCount, 3);
      assert.strictEqual(source.pendingCount, 0);

      // Abort out of order (middle, then last, then first) to confirm each
      // command's listener was independently rebound to its own node in the
      // destination queue, and that cancelling one doesn't settle or corrupt
      // the others still queued.
      controllers[1].abort();
      await assert.rejects(promises[1], AbortError);
      assert.deepStrictEqual(settled, [false, true, false]);
      assert.strictEqual(destination.pendingCount, 2);

      controllers[2].abort();
      await assert.rejects(promises[2], AbortError);
      assert.deepStrictEqual(settled, [false, true, true]);
      assert.strictEqual(destination.pendingCount, 1);

      controllers[0].abort();
      await assert.rejects(promises[0], AbortError);
      assert.deepStrictEqual(settled, [true, true, true]);

      // Check the destination queue by actually traversing it (not just its
      // length counter), to confirm the linked list itself wasn't corrupted
      // by the three removals above.
      assert.strictEqual(destination.extractAllCommands().length, 0);

      // None of the cancellations should have reached back into the
      // already-drained source queue.
      assert.strictEqual(source.extractAllCommands().length, 0);
    });
  });

  describe('prelude', () => {
    function prelude() {
      const outcomes: Array<unknown> = [];
      return {
        outcomes,
        prelude: {
          args: ['CLIENT', 'CACHING', 'NO'],
          onReply: (err?: unknown) => { outcomes.push(err ?? 'ok'); }
        }
      };
    }

    function written(queue: RedisCommandsQueue) {
      return [...queue.commandsToWrite()].map(chunks => chunks.join('')).join('');
    }

    it('writes the prelude and its command as one chunk, prelude first', () => {
      const queue = createQueue();
      const { prelude: p } = prelude();
      queue.addCommand(['GET', 'k'], { prelude: p }).catch(() => {});

      const chunks = [...queue.commandsToWrite()];
      assert.strictEqual(chunks.length, 1);
      assert.strictEqual(
        chunks[0].join(''),
        '*3\r\n$6\r\nCLIENT\r\n$7\r\nCACHING\r\n$2\r\nNO\r\n*2\r\n$3\r\nGET\r\n$1\r\nk\r\n'
      );
    });

    it('reports the prelude reply and resolves the command with its own reply', async () => {
      const queue = createQueue();
      const { prelude: p, outcomes } = prelude();
      const promise = queue.addCommand(['GET', 'k'], { prelude: p });
      written(queue);

      queue.decoder.write(Buffer.from('+OK\r\n$1\r\nv\r\n'));

      assert.strictEqual(await promise, 'v');
      assert.deepStrictEqual(outcomes, ['ok']);
    });

    it('reports a prelude error reply without rejecting the command', async () => {
      const queue = createQueue();
      const { prelude: p, outcomes } = prelude();
      const promise = queue.addCommand(['GET', 'k'], { prelude: p });
      written(queue);

      queue.decoder.write(Buffer.from('-ERR denied\r\n$1\r\nv\r\n'));

      assert.strictEqual(await promise, 'v');
      assert.strictEqual(outcomes.length, 1);
      assert.match(String(outcomes[0]), /denied/);
    });

    it('is rejected as a whole when the queue has room for only one of the two', async () => {
      const queue = new RedisCommandsQueue(3, 2, () => {}, 'test-client');
      queue.addCommand(['PING']).catch(() => {});
      const { prelude: p, outcomes } = prelude();

      await assert.rejects(queue.addCommand(['GET', 'k'], { prelude: p }), /The queue is full/);

      assert.strictEqual(written(queue), '*1\r\n$4\r\nPING\r\n', 'the prelude must not be written');
      assert.deepStrictEqual(outcomes, []);
    });

    it('writes neither when the command fails to encode', async () => {
      const queue = createQueue();
      const { prelude: p } = prelude();
      const promise = queue.addCommand([1 as never], { prelude: p });

      assert.strictEqual(written(queue), '');
      await assert.rejects(promise, TypeError);
    });

    it('is removed as a whole when aborted before it is written', async () => {
      const queue = createQueue();
      const controller = new AbortController();
      const { prelude: p } = prelude();
      const promise = queue.addCommand(['GET', 'k'], { prelude: p, abortSignal: controller.signal });

      controller.abort();

      await assert.rejects(promise, AbortError);
      assert.strictEqual(written(queue), '');
    });

    it('is removed as a whole when it times out before it is written', async () => {
      const queue = createQueue();
      const { prelude: p } = prelude();
      const promise = queue.addCommand(['GET', 'k'], { prelude: p, timeout: 1 });

      await assert.rejects(promise, TimeoutError);
      assert.strictEqual(written(queue), '');
    });

    it('fails both when the connection is lost after the write', async () => {
      const queue = createQueue();
      const { prelude: p, outcomes } = prelude();
      const promise = queue.addCommand(['GET', 'k'], { prelude: p });
      written(queue);

      queue.flushAll(sent => new DisconnectsClientError(sent));

      await assert.rejects(promise, DisconnectsClientError);
      assert.strictEqual(outcomes.length, 1);
      assert.ok(outcomes[0] instanceof DisconnectsClientError);
    });

    it('travels with its command when extracted and prepended to another queue', () => {
      const source = createQueue();
      const destination = createQueue();
      const { prelude: p } = prelude();
      source.addCommand(['GET', 'k'], { prelude: p }).catch(() => {});

      destination.prependCommandsToWrite(source.extractAllCommands());

      assert.strictEqual(written(source), '');
      assert.match(written(destination), /^\*3\r\n\$6\r\nCLIENT.*GET/s);
    });
  });

  describe('addBatch', () => {
    const MULTI = [{ args: ['MULTI'] }, { args: ['SET', 'k', 'v'] }, { args: ['EXEC'] }];

    function written(queue: RedisCommandsQueue) {
      return [...queue.commandsToWrite()].map(chunks => chunks.join('')).join('');
    }

    function outcomes(promises: Array<Promise<unknown>>) {
      return Promise.all(promises.map(promise => promise.then(
        () => 'resolved',
        (err: Error) => err.constructor.name
      )));
    }

    it('times out the whole batch with one timer while it is still queued', async () => {
      const queue = createQueue();
      queue.addCommand(['PING']).catch(() => {});
      const promises = queue.addBatch(MULTI, { chainId: Symbol('MULTI Chain'), timeout: 1 });
      queue.addCommand(['PING']).catch(() => {});

      assert.deepStrictEqual(await outcomes(promises), ['TimeoutError', 'TimeoutError', 'TimeoutError']);
      assert.strictEqual(written(queue), '*1\r\n$4\r\nPING\r\n*1\r\n$4\r\nPING\r\n');
    });

    it('arms the timeout and abort listener on the first command only', () => {
      const queue = createQueue();
      queue.addBatch(MULTI, {
        chainId: Symbol('MULTI Chain'),
        timeout: 1000,
        abortSignal: new AbortController().signal
      }).forEach(promise => promise.catch(() => {}));

      const [head, ...rest] = queue.extractAllCommands();
      assert.ok(head.timerEntry);
      assert.ok(head.abort);
      assert.deepStrictEqual(rest.map(command => [command.timerEntry, command.abort]), [[undefined, undefined], [undefined, undefined]]);
    });

    it('stops the timer once the first command is written', async () => {
      const queue = createQueue();
      const promises = queue.addBatch(MULTI, { chainId: Symbol('MULTI Chain'), timeout: 1 });

      const toWrite = queue.commandsToWrite();
      assert.match(toWrite.next().value!.join(''), /MULTI/);
      await wait(10);
      assert.match([...toWrite].map(chunks => chunks.join('')).join(''), /SET.*EXEC/s);

      queue.decoder.write(Buffer.from('+OK\r\n+QUEUED\r\n*1\r\n+OK\r\n'));
      assert.deepStrictEqual(await outcomes(promises), ['resolved', 'resolved', 'resolved']);
    });

    it('removes the whole batch when aborted before it is written', async () => {
      const queue = createQueue();
      const controller = new AbortController();
      const promises = queue.addBatch(MULTI, { chainId: Symbol('MULTI Chain'), abortSignal: controller.signal });

      controller.abort();

      assert.deepStrictEqual(await outcomes(promises), ['AbortError', 'AbortError', 'AbortError']);
      assert.strictEqual(written(queue), '');
    });

    it('rejects the whole batch when the signal is already aborted', async () => {
      const queue = createQueue();
      let cancelled = 0;
      const promises = queue.addBatch(MULTI, {
        chainId: Symbol('MULTI Chain'),
        abortSignal: AbortSignal.abort(),
        onCancel: () => cancelled++
      });

      assert.deepStrictEqual(await outcomes(promises), ['AbortError', 'AbortError', 'AbortError']);
      assert.strictEqual(written(queue), '');
      assert.strictEqual(cancelled, 1);
    });

    it('rejects the whole batch when the timeout is invalid', async () => {
      const queue = createQueue();
      const promises = queue.addBatch(MULTI, { chainId: Symbol('MULTI Chain'), timeout: -1 });

      assert.deepStrictEqual(await outcomes(promises), ['RangeError', 'RangeError', 'RangeError']);
      assert.strictEqual(written(queue), '');
    });

    it('calls onCancel only for a batch that was never written', async () => {
      const queue = createQueue();
      let cancelled = 0;
      const timedOut = queue.addBatch(MULTI, { chainId: Symbol('MULTI Chain'), timeout: 1, onCancel: () => cancelled++ });
      await outcomes(timedOut);
      assert.strictEqual(cancelled, 1);

      const sent = queue.addBatch(MULTI, { chainId: Symbol('MULTI Chain'), timeout: 1, onCancel: () => cancelled++ });
      written(queue);
      queue.flushAll(sent => new DisconnectsClientError(sent));
      assert.deepStrictEqual(await outcomes(sent), ['DisconnectsClientError', 'DisconnectsClientError', 'DisconnectsClientError']);
      assert.strictEqual(cancelled, 1);
    });

    it('keeps the queued tail of a partly written batch out of the timeout', async () => {
      const queue = createQueue();
      const promises = queue.addBatch(MULTI, { chainId: Symbol('Pipeline Chain'), timeout: 1 });

      queue.commandsToWrite().next();
      await wait(10);

      assert.match(written(queue), /SET.*EXEC/s);
      queue.decoder.write(Buffer.from('+OK\r\n+QUEUED\r\n*1\r\n+OK\r\n'));
      assert.deepStrictEqual(await outcomes(promises), ['resolved', 'resolved', 'resolved']);
    });

    describe('chain already started by an ASKING', () => {
      function askingChain(queue: RedisCommandsQueue, options: { timeout?: number, abortSignal?: AbortSignal }) {
        const chainId = Symbol('asking chain');
        const asking = queue.addCommand(['ASKING'], { chainId });
        const batch = queue.addBatch(MULTI, { chainId, ...options });
        // Only ASKING is written, as when the socket stops to drain.
        queue.commandsToWrite().next();
        return { asking, batch };
      }

      it('does not time out the batch', async () => {
        const queue = createQueue();
        const { asking, batch } = askingChain(queue, { timeout: 1 });
        await wait(10);

        assert.match(written(queue), /MULTI.*SET.*EXEC/s);
        queue.decoder.write(Buffer.from('+OK\r\n+OK\r\n+QUEUED\r\n*1\r\n+OK\r\n'));
        assert.deepStrictEqual(await outcomes([asking, ...batch]), ['resolved', 'resolved', 'resolved', 'resolved']);
      });

      it('does not abort the batch', async () => {
        const queue = createQueue();
        const controller = new AbortController();
        const { asking, batch } = askingChain(queue, { abortSignal: controller.signal });
        controller.abort();

        assert.match(written(queue), /MULTI.*SET.*EXEC/s);
        queue.decoder.write(Buffer.from('+OK\r\n+OK\r\n+QUEUED\r\n*1\r\n+OK\r\n'));
        assert.deepStrictEqual(await outcomes([asking, ...batch]), ['resolved', 'resolved', 'resolved', 'resolved']);
      });

      it('keeps its own timer when the maintenance timeout is set', () => {
        const queue = createQueue();
        const { batch } = askingChain(queue, { timeout: 1000 });
        batch.forEach(promise => promise.catch(() => {}));
        queue.setMaintenanceCommandTimeout(1);

        const [head] = queue.extractAllCommands();
        assert.strictEqual(head.effectiveTimeout, 1000);
        assert.strictEqual(head.wasInMaintenance, false);
      });
    });

    describe('maintenance timeout', () => {
      it('replaces the batch timer with one maintenance timer', async () => {
        const queue = createQueue();
        const promises = queue.addBatch(MULTI, { chainId: Symbol('MULTI Chain') });

        queue.setMaintenanceCommandTimeout(1);

        assert.deepStrictEqual(
          await outcomes(promises),
          ['CommandTimeoutDuringMaintenanceError', 'CommandTimeoutDuringMaintenanceError', 'CommandTimeoutDuringMaintenanceError']
        );
        assert.strictEqual(written(queue), '');
      });

      it('applies to a batch queued during maintenance', async () => {
        const queue = createQueue();
        queue.setMaintenanceCommandTimeout(1);
        const promises = queue.addBatch(MULTI, { chainId: Symbol('MULTI Chain'), timeout: 1000 });

        assert.deepStrictEqual(
          await outcomes(promises),
          ['CommandTimeoutDuringMaintenanceError', 'CommandTimeoutDuringMaintenanceError', 'CommandTimeoutDuringMaintenanceError']
        );
      });

      it('does not arm a timer on the tail of a batch that started writing', async () => {
        const queue = createQueue();
        const promises = queue.addBatch(MULTI, { chainId: Symbol('MULTI Chain') });
        queue.commandsToWrite().next();

        queue.setMaintenanceCommandTimeout(1);
        await wait(10);

        assert.match(written(queue), /SET.*EXEC/s);
        queue.decoder.write(Buffer.from('+OK\r\n+QUEUED\r\n*1\r\n+OK\r\n'));
        assert.deepStrictEqual(await outcomes(promises), ['resolved', 'resolved', 'resolved']);
      });
    });

    describe('moved to another queue', () => {
      it('still times out as a whole', async () => {
        const source = createQueue();
        const destination = createQueue();
        const promises = source.addBatch(MULTI, { chainId: Symbol('MULTI Chain'), timeout: 5 });

        destination.prependCommandsToWrite(source.extractAllCommands());

        assert.deepStrictEqual(await outcomes(promises), ['TimeoutError', 'TimeoutError', 'TimeoutError']);
        assert.strictEqual(written(destination), '');
      });

      it('is rejected as a whole when its timer fired before the move', async () => {
        const source = createQueue();
        const destination = createQueue();
        const promises = source.addBatch(MULTI, { chainId: Symbol('MULTI Chain'), timeout: 1 });
        const extracted = source.extractAllCommands();
        await wait(5);

        destination.prependCommandsToWrite(extracted);

        assert.deepStrictEqual(await outcomes(promises), ['TimeoutError', 'TimeoutError', 'TimeoutError']);
        assert.strictEqual(written(destination), '');
      });
    });
  });

  describe('sunsubscribe pushes sent by the server', () => {
    function push(type: string, channel: string, count: number) {
      return Buffer.from(
        `>3\r\n$${type.length}\r\n${type}\r\n$${channel.length}\r\n${channel}\r\n:${count}\r\n`
      );
    }

    function drain(queue: RedisCommandsQueue) {
      for (const _ of queue.commandsToWrite());
    }

    async function createSubscribedQueue(...channels: Array<string>) {
      const moved: Array<string> = [],
        queue = new RedisCommandsQueue(3, null, channel => moved.push(channel), 'test-client');
      for (const [i, channel] of channels.entries()) {
        const subscribed = queue.subscribe(PUBSUB_TYPE.SHARDED, channel, () => {});
        drain(queue);
        queue.decoder.write(push('ssubscribe', channel, i + 1));
        await subscribed;
      }
      return { queue, moved };
    }

    it('does not take them as the reply of an in-flight command', async () => {
      const { queue, moved } = await createSubscribedQueue('a', 'b');
      const first = queue.addCommand(['GET', '1']),
        second = queue.addCommand(['GET', '2']);
      drain(queue);
      queue.decoder.write(push('sunsubscribe', 'a', 1));
      queue.decoder.write(push('sunsubscribe', 'b', 0));
      queue.decoder.write(Buffer.from('$1\r\n1\r\n$1\r\n2\r\n'));

      assert.deepStrictEqual(await Promise.all([first, second]), ['1', '2']);
      assert.deepStrictEqual(moved, ['a', 'b']);
    });

    it('does not take them as the reply of an in-flight SSUBSCRIBE', async () => {
      const { queue, moved } = await createSubscribedQueue('a');
      let settled = false;
      const subscribed = queue.subscribe(PUBSUB_TYPE.SHARDED, 'b', () => {})!
        .then(() => { settled = true; });
      drain(queue);
      queue.decoder.write(push('sunsubscribe', 'a', 0));
      await wait(0);
      assert.strictEqual(settled, false);
      assert.deepStrictEqual(moved, ['a']);

      queue.decoder.write(push('ssubscribe', 'b', 1));
      await subscribed;
    });

    it('does not take them as the reply of a SUNSUBSCRIBE of another channel', async () => {
      const { queue, moved } = await createSubscribedQueue('a', 'b');
      const unsubscribed = queue.unsubscribe(PUBSUB_TYPE.SHARDED, 'b');
      drain(queue);
      queue.decoder.write(push('sunsubscribe', 'a', 1));
      assert.deepStrictEqual(moved, ['a']);
      assert.strictEqual(queue.isEmpty(), false);

      queue.decoder.write(push('sunsubscribe', 'b', 0));
      await unsubscribed;
      assert.deepStrictEqual(moved, ['a']);
    });

    it('does not report a channel that is being unsubscribed as moved', async () => {
      const { queue, moved } = await createSubscribedQueue('a');
      const unsubscribed = queue.unsubscribe(PUBSUB_TYPE.SHARDED, 'a');
      drain(queue);
      // one for the slot that moved, one for the SUNSUBSCRIBE
      queue.decoder.write(push('sunsubscribe', 'a', 0));
      queue.decoder.write(push('sunsubscribe', 'a', 0));
      await unsubscribed;
      assert.deepStrictEqual(moved, []);
    });

    describe('while a SUNSUBSCRIBE waits behind an in-flight SSUBSCRIBE', () => {
      const first = () => {},
        second = () => {},
        third = () => {};

      async function createQueue() {
        const moved: Array<[string, Array<unknown>, boolean]> = [],
          queue = new RedisCommandsQueue(3, null, (channel, listeners) => {
            moved.push([channel, [...listeners.strings, ...listeners.buffers], listeners.unsubscribing]);
          }, 'test-client');
        for (const [channel, listener] of [['a', first], ['b', first], ['b', second]] as const) {
          const subscribed = queue.subscribe(PUBSUB_TYPE.SHARDED, channel, listener);
          drain(queue);
          if (subscribed) queue.decoder.write(push('ssubscribe', channel, 1));
          await subscribed;
        }
        const inFlight = queue.subscribe(PUBSUB_TYPE.SHARDED, 'c', first)!;
        return { queue, moved, inFlight };
      }

      for (const [title, args, expected] of [
        ['of the channel', ['a'], [['b', [first, second], false]]],
        ['of one listener', [['a', 'b'], first], [['b', [second], false]]],
        ['of every channel', [], []]
      ] as const) {
        it(`does not move what the SUNSUBSCRIBE ${title} removes`, async () => {
          const { queue, moved, inFlight } = await createQueue();
          const unsubscribed = queue.unsubscribe(
            PUBSUB_TYPE.SHARDED,
            args[0] as string | Array<string> | undefined,
            args[1]
          );
          drain(queue);
          queue.decoder.write(push('sunsubscribe', 'a', 1));
          queue.decoder.write(push('sunsubscribe', 'b', 0));
          assert.deepStrictEqual(moved, expected);

          queue.decoder.write(push('ssubscribe', 'c', 1));
          await inFlight;
          queue.decoder.write(push('sunsubscribe', args.length === 0 ? 'c' : 'a', 0));
          await unsubscribed;
          assert.strictEqual(queue.isEmpty(), true);
        });
      }

      for (const [title, args, expected] of [
        ['of the channel', ['a'], [['b', [first, second], false]]],
        ['of both channels', [['a', 'b']], []],
        ['of one listener', [['a', 'b'], first], [['b', [second], false]]],
        ['of every channel', [], []]
      ] as const) {
        it(`reports a SUNSUBSCRIBE ${title} as done when the connection fails after the move`, async () => {
          const { queue, moved, inFlight } = await createQueue();
          const unsubscribed = queue.unsubscribe(
            PUBSUB_TYPE.SHARDED,
            args[0] as string | Array<string> | undefined,
            args[1]
          );
          drain(queue);
          queue.decoder.write(push('sunsubscribe', 'a', 1));
          queue.decoder.write(push('sunsubscribe', 'b', 0));
          queue.flushWaitingForReply(new DisconnectsClientError(true));
          await assert.rejects(inFlight, DisconnectsClientError);
          await unsubscribed;
          assert.deepStrictEqual(moved, expected);
        });
      }

      for (const [title, args] of [
        ['of two channels', [['a', 'b']]],
        ['of one listener', [['a', 'b', 'd'], first]],
        ['of one Buffer listener', [['a', 'b', 'd'], third, true]],
        ['of every channel', []]
      ] as const) {
        it(`rejects a SUNSUBSCRIBE ${title} when only some channels moved before the connection failed`, async () => {
          const { queue, moved, inFlight } = await createQueue();
          for (const channel of ['a', 'b']) {
            await queue.subscribe(PUBSUB_TYPE.SHARDED, channel, third, true);
          }
          const failed = queue.unsubscribe(
            PUBSUB_TYPE.SHARDED,
            args[0] as Array<string> | undefined,
            args[1],
            args[2]
          );
          drain(queue);
          queue.decoder.write(push('sunsubscribe', 'a', 1));
          queue.flushWaitingForReply(new DisconnectsClientError(true));
          await assert.rejects(inFlight, DisconnectsClientError);
          await assert.rejects(failed!, DisconnectsClientError);

          // `b` stays subscribed
          moved.length = 0;
          queue.decoder.write(push('sunsubscribe', 'b', 0));
          assert.deepStrictEqual(moved, [['b', [first, second, third], false]]);
        });
      }

      it('does not move a Buffer listener that the SUNSUBSCRIBE removes', async () => {
        const { queue, moved, inFlight } = await createQueue();
        await queue.subscribe(PUBSUB_TYPE.SHARDED, 'b', first, true);
        await queue.subscribe(PUBSUB_TYPE.SHARDED, 'b', third, true);
        // 'b' keeps other listeners, so only 'd' is sent
        const unsubscribed = queue.unsubscribe(PUBSUB_TYPE.SHARDED, ['b', 'd'], first, true);
        drain(queue);
        queue.decoder.write(push('sunsubscribe', 'b', 1));
        assert.deepStrictEqual(moved, [['b', [first, second, third], false]]);

        queue.decoder.write(push('ssubscribe', 'c', 1));
        await inFlight;
        queue.decoder.write(push('sunsubscribe', 'd', 1));
        await unsubscribed;
      });

      it('forgets a failed SUNSUBSCRIBE whose channels array changed meanwhile', async () => {
        const { queue, moved, inFlight } = await createQueue();
        const channels = ['a', 'b'],
          failed = queue.unsubscribe(PUBSUB_TYPE.SHARDED, channels);
        drain(queue);
        channels.length = 0;
        queue.flushWaitingForReply(new DisconnectsClientError(true));
        await assert.rejects(failed!, DisconnectsClientError);
        await assert.rejects(inFlight, DisconnectsClientError);

        queue.decoder.write(push('sunsubscribe', 'a', 0));
        assert.deepStrictEqual(moved, [['a', [first], false]]);
      });

      it('leaves a re-subscribe of the channel to its own reply', async () => {
        const { queue, moved, inFlight } = await createQueue();
        const unsubscribed = queue.unsubscribe(PUBSUB_TYPE.SHARDED, 'a'),
          resubscribed = queue.subscribe(PUBSUB_TYPE.SHARDED, 'a', second)!;
        drain(queue);
        queue.decoder.write(push('sunsubscribe', 'a', 0));
        assert.deepStrictEqual(moved, []);

        queue.decoder.write(push('ssubscribe', 'c', 1));
        queue.decoder.write(push('sunsubscribe', 'a', 1));
        queue.decoder.write(push('ssubscribe', 'a', 2));
        await Promise.all([inFlight, unsubscribed, resubscribed]);
        queue.decoder.write(push('sunsubscribe', 'a', 1));
        assert.deepStrictEqual(moved, [['a', [second], false]]);
      });
    });

    it('ignores the late reply of a SUNSUBSCRIBE without channels that a move already settled', async () => {
      const { queue, moved } = await createSubscribedQueue('a');
      const unsubscribed = queue.unsubscribe(PUBSUB_TYPE.SHARDED),
        reply = queue.addCommand(['GET', '1']);
      drain(queue);
      queue.decoder.write(push('sunsubscribe', 'a', 0));
      await unsubscribed;

      // nothing was left to unsubscribe, so the server names no channel
      assert.deepStrictEqual(queue.decoder.write(Buffer.from('>3\r\n$12\r\nsunsubscribe\r\n_\r\n:0\r\n')) ?? [], []);
      queue.decoder.write(Buffer.from('$1\r\n1\r\n'));
      assert.strictEqual(await reply, '1');
      assert.deepStrictEqual(moved, []);
    });

    for (const [title, channels] of [
      ['repeated channels', ['a', 'a']],
      ['Buffer channels', [Buffer.from('a')]],
      ['channels with a lone surrogate', ['\ud800']]
    ] as const) {
      it(`takes them as the replies of a SUNSUBSCRIBE of ${title}`, async () => {
        const { queue, moved } = await createSubscribedQueue('a', 'b');
        // the types only allow strings, but Buffers reach the server too
        const unsubscribed = queue.unsubscribe(PUBSUB_TYPE.SHARDED, channels as unknown as Array<string>);
        drain(queue);
        for (const channel of channels) {
          assert.strictEqual(queue.isEmpty(), false);
          queue.decoder.write(Buffer.concat([
            Buffer.from(`>3\r\n$12\r\nsunsubscribe\r\n$${Buffer.from(channel as string).length}\r\n`),
            Buffer.from(channel as string),
            Buffer.from('\r\n:1\r\n')
          ]));
        }
        assert.strictEqual(queue.isEmpty(), true);
        await unsubscribed;
        assert.deepStrictEqual(moved, []);
      });
    }

    it('takes them as replies again after a reconnect in the middle of a SUNSUBSCRIBE', async () => {
      const { queue, moved } = await createSubscribedQueue('a', 'b');
      const lost = queue.unsubscribe(PUBSUB_TYPE.SHARDED, ['a', 'b']);
      drain(queue);
      queue.decoder.write(push('sunsubscribe', 'a', 1));
      queue.flushWaitingForReply(new DisconnectsClientError(true));
      await assert.rejects(lost!, DisconnectsClientError);

      const resubscribed = queue.resubscribe();
      drain(queue);
      queue.decoder.write(push('ssubscribe', 'a', 1));
      queue.decoder.write(push('ssubscribe', 'b', 2));
      await resubscribed;

      const unsubscribed = queue.unsubscribe(PUBSUB_TYPE.SHARDED, 'a');
      drain(queue);
      queue.decoder.write(push('sunsubscribe', 'b', 1));
      queue.decoder.write(push('sunsubscribe', 'a', 0));
      await unsubscribed;
      assert.deepStrictEqual(moved, ['b']);
      assert.strictEqual(queue.isEmpty(), true);
    });
  });

  describe('RESP2 pub/sub decoder reset', () => {
    function createResp2Queue() {
      return new RedisCommandsQueue(2, null, () => {}, 'test-client');
    }

    function drain(queue: RedisCommandsQueue) {
      for (const _ of queue.commandsToWrite());
    }

    function reply(...items: Array<string | number>) {
      return Buffer.from(
        `*${items.length}\r\n` +
        items.map(item => typeof item === 'number' ? `:${item}\r\n` : `$${item.length}\r\n${item}\r\n`).join('')
      );
    }

    async function get(queue: RedisCommandsQueue) {
      const promise = queue.addCommand(['GET', 'k']);
      drain(queue);
      queue.decoder.write(Buffer.from('$1\r\nv\r\n'));
      return promise;
    }

    it('leaves pub/sub mode after the last channel is unsubscribed', async () => {
      const queue = createResp2Queue();
      const subscribed = queue.subscribe(PUBSUB_TYPE.CHANNELS, 'a', () => {});
      drain(queue);
      queue.decoder.write(reply('subscribe', 'a', 1));
      await subscribed;

      const unsubscribed = queue.unsubscribe(PUBSUB_TYPE.CHANNELS, 'a');
      drain(queue);
      queue.decoder.write(reply('unsubscribe', 'a', 0));
      await unsubscribed;

      assert.strictEqual(await get(queue), 'v');
    });

    it('leaves pub/sub mode when adopted listeners are moved away before their SUBSCRIBE replies', async () => {
      const source = createResp2Queue();
      source.subscribe(PUBSUB_TYPE.CHANNELS, 'a', () => {})?.catch(() => {});
      const queue = createResp2Queue();
      const adopted = queue.extendPubSubListeners(
        PUBSUB_TYPE.CHANNELS,
        source.removeAllPubSubListeners()[PUBSUB_TYPE.CHANNELS]
      );
      drain(queue);

      queue.removeAllPubSubListeners();
      const unsubscribed = queue.unsubscribe(PUBSUB_TYPE.CHANNELS);
      drain(queue);
      queue.decoder.write(reply('subscribe', 'a', 1));
      queue.decoder.write(reply('unsubscribe', 'a', 0));
      await Promise.all([adopted, unsubscribed]);

      assert.strictEqual(await get(queue), 'v');
    });

    for (const flush of ['flushWaitingForReply', 'flushAll'] as const) {
      it(`leaves pub/sub mode after ${flush} rejects an in-flight SUBSCRIBE`, async () => {
        const queue = createResp2Queue();
        const lost = queue.subscribe(PUBSUB_TYPE.CHANNELS, 'a', () => {});
        drain(queue);
        queue[flush](new DisconnectsClientError(true));
        await assert.rejects(lost!, DisconnectsClientError);
        assert.strictEqual(queue.isPubSubActive, false);

        const subscribed = queue.subscribe(PUBSUB_TYPE.CHANNELS, 'b', () => {});
        drain(queue);
        queue.decoder.write(reply('subscribe', 'b', 1));
        await subscribed;
        const unsubscribed = queue.unsubscribe(PUBSUB_TYPE.CHANNELS, 'b');
        drain(queue);
        queue.decoder.write(reply('unsubscribe', 'b', 0));
        await unsubscribed;

        assert.strictEqual(await get(queue), 'v');
      });
    }

    async function monitorOneLine(queue: RedisCommandsQueue) {
      const lines: Array<string> = [];
      const monitoring = queue.monitor(reply => lines.push(String(reply)));
      drain(queue);
      queue.decoder.write(Buffer.from('+OK\r\n'));
      await monitoring;
      queue.decoder.write(Buffer.from('+1 [0 127.0.0.1:1] "PING"\r\n'));
      return lines;
    }

    it('delivers MONITOR lines after a RESET is lost to a disconnect', async () => {
      const queue = createQueue();
      const lost = queue.reset(Symbol('reset'));
      drain(queue);
      queue.flushWaitingForReply(new DisconnectsClientError(true));
      await assert.rejects(lost, DisconnectsClientError);

      assert.deepStrictEqual(await monitorOneLine(queue), ['1 [0 127.0.0.1:1] "PING"']);
    });

    it('leaves RESP2 pub/sub mode after a RESET is lost to a disconnect', async () => {
      const queue = createResp2Queue();
      const lost = queue.reset(Symbol('reset'));
      drain(queue);
      queue.flushWaitingForReply(new DisconnectsClientError(true));
      await assert.rejects(lost, DisconnectsClientError);

      const subscribed = queue.subscribe(PUBSUB_TYPE.CHANNELS, 'a', () => {});
      drain(queue);
      queue.decoder.write(reply('subscribe', 'a', 1));
      await subscribed;
      const unsubscribed = queue.unsubscribe(PUBSUB_TYPE.CHANNELS, 'a');
      drain(queue);
      queue.decoder.write(reply('unsubscribe', 'a', 0));
      await unsubscribed;

      const list = queue.addCommand(['LRANGE', 'l', '0', '-1']);
      drain(queue);
      queue.decoder.write(reply('message', 'a', 'b'));
      assert.deepStrictEqual(await list, ['message', 'a', 'b']);
    });

    it('delivers MONITOR lines after a RESP2 SUBSCRIBE replaces the RESET handler', async () => {
      const queue = createResp2Queue();
      const reset = queue.reset(Symbol('reset'));
      const subscribed = queue.subscribe(PUBSUB_TYPE.CHANNELS, 'a', () => {});
      drain(queue);
      queue.decoder.write(Buffer.from('+RESET\r\n'));
      queue.decoder.write(reply('subscribe', 'a', 1));
      await Promise.all([reset, subscribed]);
      const unsubscribed = queue.unsubscribe(PUBSUB_TYPE.CHANNELS, 'a');
      drain(queue);
      queue.decoder.write(reply('unsubscribe', 'a', 0));
      await unsubscribed;

      assert.deepStrictEqual(await monitorOneLine(queue), ['1 [0 127.0.0.1:1] "PING"']);
    });
  });

  describe('rejectInFlight', () => {
    function track(promise: Promise<unknown>) {
      const state: { status: 'pending' | 'resolved' | 'rejected', value?: unknown, error?: Error } = { status: 'pending' };
      promise.then(
        value => Object.assign(state, { status: 'resolved', value }),
        error => Object.assign(state, { status: 'rejected', error })
      );
      return state;
    }

    function drain(queue: RedisCommandsQueue) {
      return [...queue.commandsToWrite()].map(chunks => chunks.join('')).join('');
    }

    function assertRejected(state: ReturnType<typeof track>, type: new (...args: never[]) => Error, message?: RegExp) {
      assert.strictEqual(state.status, 'rejected');
      assert.strictEqual(state.error?.constructor, type);
      if (message) assert.match(state.error!.message, message);
    }

    describe('timeout', () => {
      it('rejects a written command and drops its late reply', async () => {
        const queue = createQueue();
        const a = track(queue.addCommand(['GET', 'a'], { timeout: 20, rejectInFlight: true }));
        const b = queue.addCommand(['GET', 'b']);
        drain(queue);

        await wait(40);
        assertRejected(a, TimeoutReadError, /20ms/);

        queue.decoder.write(Buffer.from('$1\r\n1\r\n$1\r\n2\r\n'));
        assert.strictEqual(await b, '2');
      });

      it('has no effect on a written command without the flag', async () => {
        const queue = createQueue();
        const a = track(queue.addCommand(['GET', 'a'], { timeout: 20 }));
        drain(queue);

        await wait(40);
        assert.strictEqual(a.status, 'pending');

        queue.decoder.write(Buffer.from('$1\r\n1\r\n'));
        await wait(0);
        assert.deepStrictEqual(a, { status: 'resolved', value: '1' });
      });

      it('rejects a queued command with TimeoutError and never writes it', async () => {
        const queue = createQueue();
        const a = track(queue.addCommand(['GET', 'a'], { timeout: 20, rejectInFlight: true }));

        await wait(40);
        assertRejected(a, TimeoutError);
        assert.strictEqual(drain(queue), '');
      });

      it('leaves the write queue intact', async () => {
        const queue = createQueue();
        const a = track(queue.addCommand(['GET', 'a'], { timeout: 20, rejectInFlight: true }));
        queue.addCommand(['GET', 'c']).catch(() => {});
        queue.addCommand(['GET', 'd']).catch(() => {});
        const toWrite = queue.commandsToWrite();
        toWrite.next();

        await wait(40);
        assertRejected(a, TimeoutReadError);
        assert.deepStrictEqual(
          [...toWrite].map(chunks => chunks.join('')),
          ['*2\r\n$3\r\nGET\r\n$1\r\nc\r\n', '*2\r\n$3\r\nGET\r\n$1\r\nd\r\n']
        );
      });

      it('stops the timer when the reply arrives', async () => {
        const queue = createQueue();
        const a = track(queue.addCommand(['GET', 'a'], { timeout: 20, rejectInFlight: true }));
        drain(queue);
        queue.decoder.write(Buffer.from('$1\r\n1\r\n'));

        await wait(40);
        assert.deepStrictEqual(a, { status: 'resolved', value: '1' });
        assert.strictEqual(queue.isEmpty(), true);
      });

      it('keeps the read error when the read queue is flushed', async () => {
        const queue = createQueue();
        const a = track(queue.addCommand(['GET', 'a'], { timeout: 20, rejectInFlight: true }));
        drain(queue);
        await wait(40);

        queue.flushWaitingForReply(new Error('closed'));
        await wait(0);
        assertRejected(a, TimeoutReadError);
        assert.strictEqual(queue.isEmpty(), true);
      });
    });

    describe('abort', () => {
      it('rejects a written command and drops its late reply', async () => {
        const queue = createQueue();
        const controller = new AbortController();
        const a = track(queue.addCommand(['GET', 'a'], { abortSignal: controller.signal, rejectInFlight: true }));
        const b = queue.addCommand(['GET', 'b']);
        drain(queue);

        controller.abort();
        await wait(0);
        assertRejected(a, AbortReadError);

        queue.decoder.write(Buffer.from('$1\r\n1\r\n$1\r\n2\r\n'));
        assert.strictEqual(await b, '2');
      });

      it('rejects a queued command with AbortError and never writes it', async () => {
        const queue = createQueue();
        const controller = new AbortController();
        const a = track(queue.addCommand(['GET', 'a'], { abortSignal: controller.signal, rejectInFlight: true }));

        controller.abort();
        await wait(0);
        assertRejected(a, AbortError);
        assert.strictEqual(drain(queue), '');
      });

      it('removes its listener from a shared signal when the reply arrives', async () => {
        const queue = createQueue();
        const controller = new AbortController();
        const { signal } = controller;
        let added = 0, removed = 0;
        const { addEventListener, removeEventListener } = signal;
        signal.addEventListener = (...args: Parameters<AbortSignal['addEventListener']>) => {
          added++;
          addEventListener.apply(signal, args);
        };
        signal.removeEventListener = (...args: Parameters<AbortSignal['removeEventListener']>) => {
          removed++;
          removeEventListener.apply(signal, args);
        };

        const states = Array.from({ length: 100 }, (_, i) =>
          track(queue.addCommand(['GET', `k${i}`], { abortSignal: signal, rejectInFlight: true }))
        );
        drain(queue);
        queue.decoder.write(Buffer.from('+OK\r\n'.repeat(100)));
        controller.abort();
        await wait(0);

        assert.ok(states.every(state => state.status === 'resolved'));
        assert.strictEqual(added, 100);
        assert.strictEqual(removed, 100);
      });

      it('read errors are not the errors of commands that were never sent', () => {
        assert.strictEqual(new AbortReadError() instanceof AbortError, false);
        assert.strictEqual(new TimeoutReadError(1) instanceof TimeoutError, false);
        assert.strictEqual(new SocketTimeoutDuringMaintenanceError(1) instanceof TimeoutError, false);
        assert.ok(new SocketTimeoutDuringMaintenanceError(1) instanceof TimeoutReadError);
      });
    });

    describe('blocking commands', () => {
      it('are not timed out after they are written', async () => {
        const queue = createQueue();
        const a = track(queue.addCommand(['BLPOP', 'q', '0'], { timeout: 20, rejectInFlight: true }));
        drain(queue);

        await wait(40);
        assert.strictEqual(a.status, 'pending');

        queue.decoder.write(Buffer.from('*-1\r\n'));
        await wait(0);
        assert.deepStrictEqual(a, { status: 'resolved', value: null });
      });

      it('still time out while queued', async () => {
        const queue = createQueue();
        const a = track(queue.addCommand(['BLPOP', 'q', '0'], { timeout: 20, rejectInFlight: true }));

        await wait(40);
        assertRejected(a, TimeoutError);
      });

      it('can still be aborted after they are written', async () => {
        const queue = createQueue();
        const controller = new AbortController();
        const a = track(queue.addCommand(['BLPOP', 'q', '0'], { abortSignal: controller.signal, rejectInFlight: true }));
        drain(queue);

        controller.abort();
        await wait(0);
        assertRejected(a, AbortReadError);
      });

      it('are recognized by a lower-case or Buffer name', async () => {
        const queue = createQueue();
        const states = [
          track(queue.addCommand(['blpop', 'q', '0'], { timeout: 20, rejectInFlight: true })),
          track(queue.addCommand([Buffer.from('BLPOP'), 'q', '0'], { timeout: 20, rejectInFlight: true }))
        ];
        drain(queue);

        await wait(40);
        assert.deepStrictEqual(states.map(state => state.status), ['pending', 'pending']);
        queue.flushWaitingForReply(new Error('closed'));
      });

      it('include XREAD without BLOCK', async () => {
        const queue = createQueue();
        const a = track(queue.addCommand(['XREAD', 'STREAMS', 's', '0'], { timeout: 20, rejectInFlight: true }));
        drain(queue);

        await wait(40);
        assert.strictEqual(a.status, 'pending');
        queue.flushWaitingForReply(new Error('closed'));
      });
    });

    describe('batches', () => {
      const MULTI = [{ args: ['MULTI'] }, { args: ['SET', 'a', '1'] }, { args: ['EXEC'] }];
      const REPLIES = '+OK\r\n+QUEUED\r\n*1\r\n+OK\r\n';

      function addMulti(queue: RedisCommandsQueue, options: { timeout?: number, abortSignal?: AbortSignal } = {}) {
        let cancelled = 0;
        const states = queue.addBatch(MULTI, {
          chainId: Symbol('MULTI Chain'),
          rejectInFlight: true,
          onCancel: () => cancelled++,
          ...options
        }).map(track);
        return { states, cancelled: () => cancelled };
      }

      it('are removed with TimeoutError when nothing is written', async () => {
        const queue = createQueue();
        const { states, cancelled } = addMulti(queue, { timeout: 20 });

        await wait(40);
        states.forEach(state => assertRejected(state, TimeoutError));
        assert.strictEqual(cancelled(), 1);
        assert.strictEqual(drain(queue), '');
      });

      it('reject every command with TimeoutReadError once written', async () => {
        const queue = createQueue();
        const { states, cancelled } = addMulti(queue, { timeout: 20 });
        const b = queue.addCommand(['GET', 'b']);
        drain(queue);

        await wait(40);
        states.forEach(state => assertRejected(state, TimeoutReadError));
        assert.strictEqual(cancelled(), 0);

        queue.decoder.write(Buffer.from(`${REPLIES}$1\r\n2\r\n`));
        assert.strictEqual(await b, '2');
      });

      it('are still written in full when only part was written', async () => {
        const queue = createQueue();
        const { states } = addMulti(queue, { timeout: 20 });
        queue.commandsToWrite().next();

        await wait(40);
        states.forEach(state => assertRejected(state, TimeoutReadError));
        assert.strictEqual(
          drain(queue),
          '*3\r\n$3\r\nSET\r\n$1\r\na\r\n$1\r\n1\r\n*1\r\n$4\r\nEXEC\r\n'
        );
      });

      it('reject every command with AbortReadError when aborted after part was written', async () => {
        const queue = createQueue();
        const controller = new AbortController();
        const { states } = addMulti(queue, { abortSignal: controller.signal });
        queue.commandsToWrite().next();

        controller.abort();
        await wait(0);
        states.forEach(state => assertRejected(state, AbortReadError));
        assert.match(drain(queue), /SET.*EXEC/s);
      });

      it('stop the timer when the last reply arrives', async () => {
        const queue = createQueue();
        const { states } = addMulti(queue, { timeout: 20 });
        drain(queue);
        queue.decoder.write(Buffer.from(REPLIES));

        await wait(40);
        assert.deepStrictEqual(states.map(state => state.status), ['resolved', 'resolved', 'resolved']);
      });

      describe('with a blocking command', () => {
        const BATCH = [{ args: ['SET', 'a', '1'] }, { args: ['BLPOP', 'q', '0'] }];

        function addBlocking(queue: RedisCommandsQueue, options: { pipeline?: boolean, timeout?: number, abortSignal?: AbortSignal }) {
          return queue.addBatch(BATCH, {
            chainId: Symbol('Chain'),
            rejectInFlight: true,
            ...options
          }).map(track);
        }

        it('do not time out a pipeline after it is written', async () => {
          const queue = createQueue();
          const states = addBlocking(queue, { pipeline: true, timeout: 20 });
          drain(queue);

          await wait(40);
          assert.deepStrictEqual(states.map(state => state.status), ['pending', 'pending']);

          queue.decoder.write(Buffer.from('+OK\r\n*-1\r\n'));
          await wait(0);
          assert.deepStrictEqual(states.map(state => state.status), ['resolved', 'resolved']);
        });

        it('still time out a pipeline while queued', async () => {
          const queue = createQueue();
          const states = addBlocking(queue, { pipeline: true, timeout: 20 });

          await wait(40);
          states.forEach(state => assertRejected(state, TimeoutError));
        });

        it('can still abort a pipeline after it is written', async () => {
          const queue = createQueue();
          const controller = new AbortController();
          const states = addBlocking(queue, { pipeline: true, abortSignal: controller.signal });
          drain(queue);

          controller.abort();
          await wait(0);
          states.forEach(state => assertRejected(state, AbortReadError));
        });

        it('still time out a MULTI after it is written', async () => {
          const queue = createQueue();
          const states = addBlocking(queue, { timeout: 20 });
          drain(queue);

          await wait(40);
          states.forEach(state => assertRejected(state, TimeoutReadError));
        });
      });

      it('pick up the flag from the options', () => {
        assert.deepStrictEqual(pickBatchOptions({ timeout: 5, rejectInFlight: true }), { timeout: 5, rejectInFlight: true });
        assert.strictEqual('rejectInFlight' in pickBatchOptions({}), false);
      });
    });

    describe('maintenance timeout', () => {
      it('re-arms a written command', async () => {
        const queue = createQueue();
        const a = track(queue.addCommand(['GET', 'a'], { timeout: 20, rejectInFlight: true }));
        drain(queue);
        queue.setMaintenanceCommandTimeout(80);

        await wait(40);
        assert.strictEqual(a.status, 'pending');

        await wait(80);
        assertRejected(a, CommandTimeoutReadDuringMaintenanceError, /80ms/);
        assert.ok(a.error instanceof TimeoutReadError);
      });

      describe('of a batch', () => {
        const MULTI = [{ args: ['MULTI'] }, { args: ['SET', 'a', '1'] }, { args: ['EXEC'] }];

        function addMulti(queue: RedisCommandsQueue, chainId = Symbol('MULTI Chain')) {
          return queue.addBatch(MULTI, { chainId, timeout: 20, rejectInFlight: true }).map(track);
        }

        async function assertRelaxed(states: Array<ReturnType<typeof track>>) {
          await wait(40);
          states.forEach(state => assert.strictEqual(state.status, 'pending'));

          await wait(80);
          states.forEach(state => assertRejected(state, CommandTimeoutReadDuringMaintenanceError, /80ms/));
        }

        it('re-arms the timer after the first command got its reply', async () => {
          const queue = createQueue();
          const [multi, ...rest] = addMulti(queue);
          drain(queue);
          queue.decoder.write(Buffer.from('+OK\r\n'));
          queue.setMaintenanceCommandTimeout(80);

          await assertRelaxed(rest);
          assert.strictEqual(multi.status, 'resolved');
        });

        it('re-arms the timer when only the first command was written and got its reply', async () => {
          const queue = createQueue();
          const [multi, ...rest] = addMulti(queue);
          queue.commandsToWrite().next();
          queue.decoder.write(Buffer.from('+OK\r\n'));
          queue.setMaintenanceCommandTimeout(80);

          await assertRelaxed(rest);
          assert.strictEqual(multi.status, 'resolved');
          assert.match(drain(queue), /^\*3\r\n\$3\r\nSET\r\n.*\*1\r\n\$4\r\nEXEC\r\n$/s);
        });

        it('re-arms the timer when its chain started before its first command was written', async () => {
          const queue = createQueue();
          const chainId = Symbol('MULTI Chain');
          queue.addCommand(['ASKING'], { chainId });
          const states = addMulti(queue, chainId);
          queue.commandsToWrite().next();
          queue.setMaintenanceCommandTimeout(80);

          await assertRelaxed(states);
        });
      });

      it('does not re-arm a command that already settled', async () => {
        const queue = createQueue();
        const a = track(queue.addCommand(['GET', 'a'], { timeout: 20, rejectInFlight: true }));
        drain(queue);
        queue.decoder.write(Buffer.from('+OK\r\n'));
        queue.setMaintenanceCommandTimeout(10);

        await wait(30);
        assert.strictEqual(a.status, 'resolved');
      });

      it('does not arm a timer on a written blocking command', async () => {
        const queue = createQueue();
        const a = track(queue.addCommand(['BLPOP', 'q', '0'], { timeout: 20, rejectInFlight: true }));
        drain(queue);
        queue.setMaintenanceCommandTimeout(10);

        await wait(30);
        assert.strictEqual(a.status, 'pending');
        queue.flushWaitingForReply(new Error('closed'));
      });

      it('does not arm a timer on a partly written pipeline with a blocking command', async () => {
        const queue = createQueue();
        const states = queue.addBatch(
          [{ args: ['SET', 'a', '1'] }, { args: ['BLPOP', 'q', '0'] }],
          { chainId: Symbol('Pipeline Chain'), pipeline: true, timeout: 20, rejectInFlight: true }
        ).map(track);
        queue.commandsToWrite().next();
        queue.setMaintenanceCommandTimeout(10);

        await wait(30);
        assert.deepStrictEqual(states.map(state => state.status), ['pending', 'pending']);
        drain(queue);
        queue.flushWaitingForReply(new Error('closed'));
      });

      it('does not arm a timer on a written command without the flag', async () => {
        const queue = createQueue();
        const a = track(queue.addCommand(['GET', 'a'], { timeout: 20 }));
        drain(queue);
        queue.setMaintenanceCommandTimeout(10);

        await wait(30);
        assert.strictEqual(a.status, 'pending');
        queue.flushWaitingForReply(new Error('closed'));
      });
    });
  });
});
