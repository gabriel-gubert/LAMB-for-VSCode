/**
 * Pure helper utilities for LAMB-for-VSCode HITL workflows (zero vscode runtime dependency).
 */

function extractTableIdxList(ruleScore) {
    if (!ruleScore || typeof ruleScore !== 'object') {
        return [];
    }
    if (Array.isArray(ruleScore.table_idx_list) && ruleScore.table_idx_list.length > 0) {
        return ruleScore.table_idx_list
            .map(n => Number(n))
            .filter(n => Number.isInteger(n) && n >= 0);
    }
    if (typeof ruleScore.table_idxs === 'string' && ruleScore.table_idxs.trim()) {
        return ruleScore.table_idxs
            .split(',')
            .map(s => Number(s.trim()))
            .filter(n => Number.isInteger(n) && n >= 0);
    }
    return [];
}

function comparePositions(aLine, aChar, bLine, bChar) {
    if (aLine !== bLine) return aLine - bLine;
    return aChar - bChar;
}

function adjustHighlightsForChanges(records, contentChanges) {
    if (!Array.isArray(records) || records.length === 0) {
        return [];
    }
    if (!Array.isArray(contentChanges) || contentChanges.length === 0) {
        return records.map(r => ({ ...r }));
    }

    let current = records.map(r => ({ ...r }));

    for (const change of contentChanges) {
        if (!change || !change.range) continue;
        const cStartLine = change.range.start.line;
        const cStartChar = change.range.start.character;
        const cEndLine = change.range.end.line;
        const cEndChar = change.range.end.character;

        const insertedText = String(change.text || '');
        const insertedLines = insertedText.split(/\r\n|\r|\n/);
        const newLineCount = insertedLines.length - 1;
        const oldLineCount = cEndLine - cStartLine;
        const lineDelta = newLineCount - oldLineCount;
        const newEndLine = cStartLine + newLineCount;
        const newEndChar = newLineCount === 0
            ? cStartChar + insertedLines[0].length
            : insertedLines[insertedLines.length - 1].length;

        const next = [];
        for (const h of current) {
            const startsBeforeChangeEnd = comparePositions(h.startLine, h.startChar, cEndLine, cEndChar) < 0;
            const endsAfterChangeStart = comparePositions(h.endLine, h.endChar, cStartLine, cStartChar) > 0;
            const isZeroWidthInside =
                comparePositions(cStartLine, cStartChar, cEndLine, cEndChar) === 0 &&
                comparePositions(h.startLine, h.startChar, cStartLine, cStartChar) <= 0 &&
                comparePositions(h.endLine, h.endChar, cStartLine, cStartChar) > 0;

            if ((startsBeforeChangeEnd && endsAfterChangeStart) || isZeroWidthInside) {
                // Highlight directly intersected an edited region -> drop it.
                continue;
            }

            if (comparePositions(h.startLine, h.startChar, cEndLine, cEndChar) >= 0) {
                const updated = { ...h };
                if (updated.startLine === cEndLine) {
                    const charDelta = newEndChar - cEndChar;
                    updated.startChar = Math.max(0, updated.startChar + charDelta);
                    if (updated.endLine === cEndLine) {
                        updated.endChar = Math.max(updated.startChar, updated.endChar + charDelta);
                    }
                }
                updated.startLine += lineDelta;
                updated.endLine += lineDelta;
                next.push(updated);
            } else {
                next.push({ ...h });
            }
        }
        current = next;
    }

    return current;
}

function filterAndReindexHighlightsForSelection(records, selStartLine, selStartChar, selEndLine, selEndChar) {
    if (!Array.isArray(records) || records.length === 0) {
        return [];
    }

    return records
        .filter(h => {
            const startsBeforeSelEnd = h.startLine < selEndLine || (h.startLine === selEndLine && h.startChar < selEndChar);
            const endsAfterSelStart = h.endLine > selStartLine || (h.endLine === selStartLine && h.endChar > selStartChar);
            return startsBeforeSelEnd && endsAfterSelStart;
        })
        .map(h => {
            let clampedStartLine = h.startLine;
            let clampedStartChar = h.startChar;
            if (h.startLine < selStartLine || (h.startLine === selStartLine && h.startChar < selStartChar)) {
                clampedStartLine = selStartLine;
                clampedStartChar = selStartChar;
            }

            let clampedEndLine = h.endLine;
            let clampedEndChar = h.endChar;
            if (h.endLine > selEndLine || (h.endLine === selEndLine && h.endChar > selEndChar)) {
                clampedEndLine = selEndLine;
                clampedEndChar = selEndChar;
            }

            const relStartLine = clampedStartLine - selStartLine;
            const relEndLine = clampedEndLine - selStartLine;
            const relStartChar = clampedStartLine === selStartLine ? clampedStartChar - selStartChar : clampedStartChar;
            const relEndChar = clampedEndLine === selStartLine ? clampedEndChar - selStartChar : clampedEndChar;

            return {
                ...h,
                startLine: relStartLine,
                startChar: relStartChar,
                endLine: relEndLine,
                endChar: relEndChar
            };
        });
}

function extractSelectionSlice(liveFullText, prefix, suffix) {
    const text = String(liveFullText || '');
    const p = String(prefix || '');
    const s = String(suffix || '');

    if (
        text.length >= p.length + s.length &&
        text.startsWith(p) &&
        text.endsWith(s)
    ) {
        return {
            ok: true,
            slice: text.slice(p.length, text.length - s.length)
        };
    }

    return {
        ok: false,
        slice: text
    };
}

function formatHighlightRange(h) {
    return `${h.startLine + 1}:${h.startChar + 1}-${h.endLine + 1}:${h.endChar + 1}`;
}

function normalizeHighlightSeverity(severity) {
    if (severity === 'critical' || severity === 'CRITICAL') return 'CRITICAL';
    if (severity === 'warning' || severity === 'WARNING') return 'WARNING';
    if (severity === 'info' || severity === 'INFO') return 'INFO';
    if (severity === 'dontTouch' || severity === 'dont_touch' || severity === 'DONT_TOUCH') return 'DONT_TOUCH';
    return 'INFO';
}

function buildMigrateCliArgs(opts) {
    const {
        alias,
        summarizationThreshold = 2048,
        reportPath,
        language,
        verbose = false,
        logprobs = false,
        highlights = [],
        highlightsFilePath,
        userComments = '',
        originalFilePath,
        previousReportPath,
        iteration = 1,
        updatedTableIdxs = [],
        feedbackHistoryPath
    } = opts;

    const cliArgs = [
        'migrate',
        '--alias', String(alias),
        '--summarization-threshold', String(summarizationThreshold)
    ];

    if (reportPath) cliArgs.push('--report', String(reportPath));
    if (language) cliArgs.push('--language', String(language));
    if (verbose) cliArgs.push('--verbose');
    if (logprobs) cliArgs.push('--logprobs');

    if (highlightsFilePath) {
        cliArgs.push('--highlights-file', String(highlightsFilePath));
    } else if (Array.isArray(highlights) && highlights.length > 0) {
        const criticalRanges = highlights.filter(r => r.severity === 'critical').map(formatHighlightRange);
        const warningRanges = highlights.filter(r => r.severity === 'warning').map(formatHighlightRange);
        const infoRanges = highlights.filter(r => r.severity === 'info').map(formatHighlightRange);
        const dontTouchRanges = highlights
            .filter(r => r.severity === 'dontTouch' || r.severity === 'dont_touch')
            .map(formatHighlightRange);

        if (criticalRanges.length > 0) cliArgs.push('--critical', ...criticalRanges);
        if (warningRanges.length > 0) cliArgs.push('--warning', ...warningRanges);
        if (infoRanges.length > 0) cliArgs.push('--info', ...infoRanges);
        if (dontTouchRanges.length > 0) cliArgs.push('--dont-touch', ...dontTouchRanges);
    }

    if (userComments && userComments.trim().length > 0) {
        cliArgs.push('--user-comments', userComments.trim());
    }

    if (originalFilePath) cliArgs.push('--original-file', String(originalFilePath));
    if (previousReportPath) cliArgs.push('--previous-report', String(previousReportPath));
    if (iteration && Number(iteration) > 1) cliArgs.push('--iteration', String(iteration));
    if (Array.isArray(updatedTableIdxs) && updatedTableIdxs.length > 0) {
        cliArgs.push('--updated-table-idxs', ...updatedTableIdxs.map(id => String(id)));
    }
    if (feedbackHistoryPath) cliArgs.push('--feedback-history', String(feedbackHistoryPath));

    return cliArgs;
}

module.exports = {
    extractTableIdxList,
    adjustHighlightsForChanges,
    filterAndReindexHighlightsForSelection,
    extractSelectionSlice,
    formatHighlightRange,
    normalizeHighlightSeverity,
    buildMigrateCliArgs
};
