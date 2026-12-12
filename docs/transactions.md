# [Transactions](https://redis.io/docs/interact/transactions/) ([`MULTI`](https://redis.io/commands/multi/)/[`EXEC`](https://redis.io/commands/exec/))

Start a [transaction](https://redis.io/docs/interact/transactions/) by calling `.multi()`, then chaining your commands. When you're done, call `.exec()` and you'll get an array back with your results:

```javascript
const [setReply, getReply] = await client.multi()
  .set('key', 'value')
  .get('another-key')
  .exec();
```

## `exec<'typed'>()`/`execTyped()`

In TypeScript, `execTyped()` infers the reply tuple from the queued commands.
It is equivalent to passing the `'typed'` type argument to `exec()`. The type
argument is TypeScript syntax, so use `execTyped()` in JavaScript.

```typescript
// JavaScript and TypeScript
const replies = await client.multi().ping().exec();
const typedReplies = await client.multi().ping().execTyped();

// TypeScript only: equivalent to execTyped()
const alsoTyped = await client.multi().ping().exec<'typed'>();
```

Each line starts a separate transaction. For a single `PING`, the last two
results are inferred as one-element tuples.

> :warning: this only works when all the commands are invoked in a single "call chain"

Standalone clients, pools, clusters and Sentinel clients also support `multi<'untyped'>()`. This returns `any`,
disabling TypeScript checks for the transaction's commands and replies. The default
`multi()` keeps those checks. This option does not change how the transaction executes.

## [`WATCH`](https://redis.io/commands/watch/)

You can also [watch](https://redis.io/docs/interact/transactions/#optimistic-locking-using-check-and-set) keys by calling `.watch()`. Your transaction will abort if any of the watched keys change or if the client reconnected between the `watch` and `exec` calls.

The `WATCH` state is stored on the connection (by the server). In case you need to run multiple `WATCH` & `MULTI` in parallel you'll need to use a [pool](./pool.md).

## `execAsPipeline`

`execAsPipeline` will execute the commands without "wrapping" it with `MULTI` & `EXEC` (and lose the transactional semantics).

```javascript
await client.multi()
  .get('a')
  .get('b')
  .execAsPipeline();
```

the difference between the above pipeline and `Promise.all`:

```javascript
await Promise.all([
  client.get('a'),
  client.get('b')
]);
```

is that if the socket disconnects during the pipeline, any unwritten commands will be discarded. i.e. if the socket disconnects after `GET a` is written to the socket, but before `GET b` is:
- using `Promise.all` - the client will try to execute `GET b` when the socket reconnects
- using `execAsPipeline` - `GET b` promise will be rejected as well
