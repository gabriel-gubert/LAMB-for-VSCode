const test = require('node:test');
const assert = require('node:assert/strict');
const {
    extractTableIdxList,
    adjustHighlightsForChanges,
    formatHighlightRange,
    normalizeHighlightSeverity,
    buildMigrateCliArgs
} = require('../src/hitlHelpers');

test('extractTableIdxList supports numeric arrays and comma-delimited strings', () => {
    assert.deepEqual(extractTableIdxList({ table_idx_list: [3, 7] }), [3, 7]);
    assert.deepEqual(extractTableIdxList({ table_idxs: '12, 19, -1, abc' }), [12, 19]);
    assert.deepEqual(extractTableIdxList({}), []);
});

test('adjustHighlightsForChanges shifts downstream highlights and drops intersected ones', () => {
    const records = [
        { startLine: 1, startChar: 0, endLine: 1, endChar: 10, severity: 'warning' },
        { startLine: 5, startChar: 2, endLine: 5, endChar: 8, severity: 'critical' }
    ];
    const updated = adjustHighlightsForChanges(records, [
        {
            range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } },
            text: 'edited\nnewline'
        }
    ]);
    assert.equal(updated.length, 1);
    assert.equal(updated[0].startLine, 6);
    assert.equal(updated[0].endLine, 6);
});

test('buildMigrateCliArgs emits HITL flags and formatted highlight coordinates', () => {
    assert.equal(normalizeHighlightSeverity('dontTouch'), 'DONT_TOUCH');
    assert.equal(formatHighlightRange({ startLine: 0, startChar: 0, endLine: 0, endChar: 5 }), '1:1-1:6');

    const args = buildMigrateCliArgs({
        alias: 'godot-3-4',
        summarizationThreshold: 2048,
        reportPath: '/tmp/report.json',
        language: 'gdscript',
        verbose: true,
        logprobs: true,
        highlightsFilePath: '/tmp/hl.json',
        userComments: 'Preserve physics loop',
        originalFilePath: '/tmp/orig.gd',
        previousReportPath: '/tmp/prev.json',
        iteration: 2,
        updatedTableIdxs: [4, 9],
        feedbackHistoryPath: '/tmp/fb.json'
    });

    assert.equal(args[0], 'migrate');
    assert.ok(args.includes('--highlights-file'));
    assert.ok(args.includes('--iteration'));
    assert.ok(args.includes('--updated-table-idxs'));
    assert.ok(args.includes('--feedback-history'));
    assert.ok(args.includes('--original-file'));
    assert.ok(args.includes('--previous-report'));
});

