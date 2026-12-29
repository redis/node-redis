import { performance } from 'node:perf_hooks';

// Standalone micro-benchmark reproducing the V8 prototype attachment loop in
// `packages/client/lib/commander.ts` (`attachConfig`) with no Redis server required.
// Run: node benchmark/lib/attach-config/index.js

class Base {}

function buildCommands(count) {
  const commands = {};
  for (let i = 0; i < count; i++) {
    commands[`cmd_${i}`] = { IS_READ_ONLY: i % 2 === 0 };
  }
  return commands;
}

const makeFn = (cmd) => function () {
  return cmd.IS_READ_ONLY ? 1 : 2;
};

function attach(commands, useDictMode) {
  class C extends Base {}
  if (useDictMode) {
    Object.create(C.prototype);
  }
  for (const [name, cmd] of Object.entries(commands)) {
    C.prototype[name] = makeFn(cmd);
  }
  return C;
}

function measureAttach(commandCount, runs = 10) {
  const commands = buildCommands(commandCount);
  // Warm up JIT
  attach(commands, false);
  attach(commands, true);

  let beforeMs = 0;
  let afterMs = 0;
  let CBefore;
  let CAfter;

  for (let i = 0; i < runs; i++) {
    let start = performance.now();
    CBefore = attach(commands, false);
    beforeMs += performance.now() - start;

    start = performance.now();
    CAfter = attach(commands, true);
    afterMs += performance.now() - start;
  }

  return {
    commandCount,
    beforeAvgMs: beforeMs / runs,
    afterAvgMs: afterMs / runs,
    CBefore,
    CAfter,
  };
}

console.log(`Node ${process.version} — attachConfig prototype-attachment benchmark (10-run avg)`);
console.log('commands | before (ms) | after (ms) | speedup');
console.log('---------|-------------|------------|--------');

let largest;
for (const count of [200, 400, 857]) {
  const r = measureAttach(count);
  largest = r;
  console.log(
    `${String(count).padStart(8)} | ${r.beforeAvgMs.toFixed(2).padStart(11)} | ${r.afterAvgMs.toFixed(2).padStart(10)} | ${(r.beforeAvgMs / r.afterAvgMs).toFixed(2)}x`
  );
}

const instBefore = Object.create(new largest.CBefore());
const instAfter = Object.create(new largest.CAfter());
const iterations = 2_000_000;

// Warm up inline caches
let acc = 0;
for (let i = 0; i < 10_000; i++) {
  acc += instBefore.cmd_0() + instBefore.cmd_428() + instBefore.cmd_856();
  acc += instAfter.cmd_0() + instAfter.cmd_428() + instAfter.cmd_856();
}

let start = performance.now();
for (let i = 0; i < iterations; i++) {
  acc += instBefore.cmd_0() + instBefore.cmd_428() + instBefore.cmd_856();
}
const dispatchBeforeMs = performance.now() - start;

start = performance.now();
for (let i = 0; i < iterations; i++) {
  acc += instAfter.cmd_0() + instAfter.cmd_428() + instAfter.cmd_856();
}
const dispatchAfterMs = performance.now() - start;

console.log(`\ncommand dispatch (${iterations * 3} calls, checksum=${acc}):`);
console.log(`  before: ${dispatchBeforeMs.toFixed(2)} ms`);
console.log(`  after:  ${dispatchAfterMs.toFixed(2)} ms`);
console.log(`  ratio:  ${(dispatchAfterMs / dispatchBeforeMs).toFixed(2)}x`);
