const vscode = require('vscode');
const { extractTableIdxList } = require('./hitlHelpers');

const COLOR_HIGH = 'rgba(40, 167, 69, 0.85)';
const COLOR_MED = 'rgba(255, 193, 7, 0.85)';
const COLOR_LOW = 'rgba(220, 53, 69, 0.85)';

const decHigh = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    overviewRulerColor: COLOR_HIGH,
    overviewRulerLane: vscode.OverviewRulerLane.Left,
    gutterIconPath: createSvgDataUri(COLOR_HIGH),
    gutterIconSize: 'contain'
});

const decMed = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    overviewRulerColor: COLOR_MED,
    overviewRulerLane: vscode.OverviewRulerLane.Left,
    gutterIconPath: createSvgDataUri(COLOR_MED),
    gutterIconSize: 'contain'
});

const decLow = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    overviewRulerColor: COLOR_LOW,
    overviewRulerLane: vscode.OverviewRulerLane.Left,
    gutterIconPath: createSvgDataUri(COLOR_LOW),
    gutterIconSize: 'contain'
});

function createSvgDataUri(color) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="6" height="24"><rect width="4" height="24" fill="${color}" rx="2"/></svg>`;
    return vscode.Uri.parse(`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`);
}

function buildCommandUri(commandId, argsObj) {
    const encoded = encodeURIComponent(JSON.stringify([argsObj]));
    return `command:${commandId}?${encoded}`;
}

function renderRuleBlock(ruleScore, sessionContext = {}) {
    const { alias = '', editedTableIdxs = new Set(), deletedTableIdxs = new Set() } = sessionContext;
    const rowIds = extractTableIdxList(ruleScore);

    let block = `## Rule #${ruleScore.rule_id}\n\n`;

    const hasEdited = rowIds.some(id => editedTableIdxs && editedTableIdxs.has(id));
    const hasDeleted = rowIds.some(id => deletedTableIdxs && deletedTableIdxs.has(id));
    if (hasEdited) {
        block += `> $(sync) **Mapping row updated** — click **Re-migrate** to re-apply.\n\n`;
    }
    if (hasDeleted) {
        block += `> $(trash) **Referenced mapping row deleted** — re-migrate to refresh rules.\n\n`;
    }

    if (ruleScore.description) {
        const formattedDesc = ruleScore.description
            .trim()
            .split('\n')
            .map(line => `> ${line.replace(/^ {4}/, '')}  `)
            .join('\n');

        block += `### Rule Description\n` +
            `${formattedDesc}\n\n`;
    }

    block += `---\n### Score & Detail\n\n` +
        `* **Confidence:** **${(ruleScore.score * 100).toFixed(1)}%** (\`${ruleScore.level}\`)\n` +
        `* **Status:** \`${ruleScore.status || 'N/A'}\`\n` +
        `* **Reason(s):** \`${ruleScore.reason || 'N/A'}\`\n` +
        `* **Operation(s):** \`${ruleScore.operations || 'N/A'}\`\n` +
        `* **Source Mapping Table Row ID(s):** \`${ruleScore.table_idxs || 'N/A'}\`\n\n`;

    // Clickable HITL actions
    const actionLinks = [];
    for (const id of rowIds) {
        const editUri = buildCommandUri('lamb-toolsuite.openMappingRowEditor', {
            alias,
            tableIdx: id,
            ruleId: ruleScore.rule_id
        });
        actionLinks.push(`[$(edit) Edit Row #${id}](${editUri})`);
    }
    if (ruleScore.range) {
        const hlUri = buildCommandUri('lamb-toolsuite.highlightRuleSnippet', {
            range: ruleScore.range,
            ruleId: ruleScore.rule_id
        });
        actionLinks.push(`[$(comment-discussion) Highlight & Comment](${hlUri})`);
    }
    if (actionLinks.length > 0) {
        block += `**Actions:** ${actionLinks.join('  |  ')}\n\n`;
    }

    if (ruleScore.input_snippet || ruleScore.output_snippet) {
        block += `---\n### Source Code Snippet(s)\n\n`;
        if (ruleScore.input_snippet) {
            const quotedInput = ruleScore.input_snippet
                .split('\n')
                .map(line => `> ${line}`)
                .join('\n');
            block += `**Input Snippet**\n> \`\`\`\n${quotedInput}\n> \`\`\`\n\n`;
        }
        if (ruleScore.output_snippet) {
            const quotedOutput = ruleScore.output_snippet
                .split('\n')
                .map(line => `> ${line}`)
                .join('\n');
            block += `**Output Snippet**\n> \`\`\`\n${quotedOutput}\n> \`\`\`\n\n`;
        }
    }

    if (ruleScore.diagnostics) {
        const diag = ruleScore.diagnostics;
        block += `---\n### Diagnostics\n\n` +
            `* **Coverage Ratio:** \`${((diag.schema_coverage_ratio || 0) * 100).toFixed(1)}%\`\n` +
            `* **Snippet Logprob Mass:** \`${((diag.snippet_logprob_mass || 0) * 100).toFixed(1)}%\` *(${diag.tokens_in_snippet || 0} tokens)*\n`;

        if (diag.matched_target_symbols && diag.matched_target_symbols.length > 0) {
            block += `* **Matched Targets:** ${diag.matched_target_symbols.map(s => `\`${s}\``).join(' ')}\n`;
        }
        if (diag.leftover_legacy_symbols && diag.leftover_legacy_symbols.length > 0) {
            block += `* **Leftover Legacy:** ${diag.leftover_legacy_symbols.map(s => `\`${s}\``).join(' ')}\n`;
        }
    }

    return block;
}

function clearDiffConfidenceGutter(editor) {
    if (!editor) return;
    editor.setDecorations(decHigh, []);
    editor.setDecorations(decMed, []);
    editor.setDecorations(decLow, []);
}

/**
 * Applies confidence score gutter indicators for applied rule snippets to the diff editor.
 * @param {vscode.TextEditor} editor Target editor in diff view
 * @param {Array} ruleScores Array of RuleConfidenceScore objects from confidence report
 * @param {Object} sessionContext Optional HITL session context ({ alias, editedTableIdxs, deletedTableIdxs })
 */
function applyDiffConfidenceGutter(editor, ruleScores, sessionContext = {}) {
    if (!editor) return;
    if (!ruleScores || !Array.isArray(ruleScores) || ruleScores.length === 0) {
        clearDiffConfidenceGutter(editor);
        return;
    }

    const groupedRules = new Map();

    for (const ruleScore of ruleScores) {
        let startLine = 0;
        let startChar = 0;
        let endLine = 0;
        let endChar = Number.MAX_SAFE_INTEGER;

        if (ruleScore.range && typeof ruleScore.range === 'object') {
            startLine = Math.max(0, (ruleScore.range.start_line || 1) - 1);
            startChar = Math.max(0, (ruleScore.range.start_column || 1) - 1);
            endLine = Math.max(startLine, (ruleScore.range.end_line || (startLine + 1)) - 1);

            const rawEndChar = ruleScore.range.end_column !== undefined ? ruleScore.range.end_column - 1 : Number.MAX_SAFE_INTEGER;
            endChar = (startLine === endLine && startChar === rawEndChar) ? startChar : rawEndChar;
        } else if (ruleScore.lines && typeof ruleScore.lines === 'string') {
            const [sLine, eLine] = ruleScore.lines.split('-').map(n => parseInt(n, 10) - 1);
            if (isNaN(sLine)) continue;
            startLine = sLine;
            endLine = isNaN(eLine) ? startLine : eLine;
        } else {
            continue;
        }

        const rangeKey = `${startLine}:${startChar}-${endLine}:${endChar}`;
        if (!groupedRules.has(rangeKey)) {
            groupedRules.set(rangeKey, {
                range: new vscode.Range(
                    new vscode.Position(startLine, startChar),
                    new vscode.Position(endLine, endChar)
                ),
                rules: []
            });
        }
        groupedRules.get(rangeKey).rules.push(ruleScore);
    }

    const highRanges = [];
    const medRanges = [];
    const lowRanges = [];

    for (const { range, rules } of groupedRules.values()) {
        if (range.isEmpty) {
            continue;
        }

        let hoverContent = '';

        rules.forEach((ruleScore, idx) => {
            hoverContent += renderRuleBlock(ruleScore, sessionContext);
            if (idx < rules.length - 1) {
                hoverContent += `\n---\n\n`;
            }
        });

        const hoverText = new vscode.MarkdownString(hoverContent, true);
        hoverText.isTrusted = true;
        hoverText.supportHtml = true;

        const decorationOptions = { range, hoverMessage: hoverText };

        const maxScore = Math.max(...rules.map(r => r.score || 0));
        if (maxScore >= 0.85) {
            highRanges.push(decorationOptions);
        } else if (maxScore >= 0.60) {
            medRanges.push(decorationOptions);
        } else {
            lowRanges.push(decorationOptions);
        }
    }

    editor.setDecorations(decHigh, highRanges);
    editor.setDecorations(decMed, medRanges);
    editor.setDecorations(decLow, lowRanges);
}

module.exports = { applyDiffConfidenceGutter, clearDiffConfidenceGutter };
