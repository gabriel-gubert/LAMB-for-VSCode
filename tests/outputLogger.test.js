const test = require('node:test');
const assert = require('node:assert/strict');
const { stripAnsi, collapseCarriageReturns, createStderrStreamLogger } = require('../src/outputLogger');

test('stripAnsi removes CSI/OSC/BEL sequences while preserving UTF-8 text', () => {
    const raw = '\u001b[32m[INFO]\u001b[0m Migrating → \u001b]0;title\u0007done\u0007';
    assert.equal(stripAnsi(raw), '[INFO] Migrating → done');
});

test('collapseCarriageReturns keeps latest tqdm progress frame', () => {
    assert.equal(collapseCarriageReturns(' 10%|#\r 50%|#####\r100%|##########\r'), '100%|##########');
    assert.equal(collapseCarriageReturns('plain line\r'), 'plain line');
});

test('createStderrStreamLogger buffers partial chunks and flushes cleanly', () => {
    const lines = [];
    const logger = createStderrStreamLogger({ appendLine: (line) => lines.push(line) });
    logger.write('\u001b[33mStep 1');
    logger.write(' complete\u001b[0m\n10%\r100%\ntrailing');
    assert.deepEqual(lines, ['Step 1 complete', '100%']);
    logger.flush();
    assert.deepEqual(lines, ['Step 1 complete', '100%', 'trailing']);
});

