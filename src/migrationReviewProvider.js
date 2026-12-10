const vscode = require('vscode');
const path = require('path');
const { extractTableIdxList } = require('./hitlHelpers');

function getNonce() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let text = '';
    for (let i = 0; i < 32; i++) {
        text += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return text;
}

class MigrationReviewProvider {
    constructor(extensionUri, context, sessionManager, handlers) {
        this._extensionUri = extensionUri;
        this._context = context;
        this._sessionManager = sessionManager;
        this._handlers = handlers;
        this._view = undefined;

        this._sessionManager.onDidChangeSession(() => this.refresh());
    }

    resolveWebviewView(webviewView) {
        this._view = webviewView;
        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this._extensionUri]
        };
        webviewView.webview.html = this._getHtml(webviewView.webview);

        webviewView.webview.onDidReceiveMessage(async (msg) => {
            try {
                switch (msg.command) {
                    case 'ready':
                        this.refresh();
                        break;
                    case 'migrateActive':
                        await vscode.commands.executeCommand('lamb-toolsuite.migrate');
                        break;
                    case 'openMappingEditor':
                        await vscode.commands.executeCommand('lamb-toolsuite.openMappingEditor');
                        break;
                    case 'updateDraftComments':
                        this._sessionManager.setDraftComments(msg.comments || '');
                        break;
                    case 'remigrate':
                        this._sessionManager.setDraftComments(msg.comments || '');
                        await vscode.commands.executeCommand('lamb-toolsuite.remigrate', { comments: msg.comments || '' });
                        break;
                    case 'cancelRun':
                        if (this._handlers && this._handlers.cancelActiveRun) {
                            this._handlers.cancelActiveRun();
                        }
                        break;
                    case 'accept':
                        await vscode.commands.executeCommand('lamb-toolsuite.acceptMigration');
                        break;
                    case 'discard':
                        await vscode.commands.executeCommand('lamb-toolsuite.discardMigration');
                        break;
                    case 'switchIteration':
                        await this._sessionManager.switchToIteration(Number(msg.index));
                        break;
                    case 'toggleDiffBaseline':
                        await vscode.commands.executeCommand('lamb-toolsuite.toggleDiffBaseline');
                        break;
                    case 'addHighlight':
                        await vscode.commands.executeCommand('lamb-toolsuite.addHighlight');
                        break;
                    case 'clearHighlights':
                        await this._clearSessionHighlights();
                        break;
                    case 'deleteHighlight':
                        await this._deleteHighlightAt(msg.uriStr, Number(msg.index));
                        break;
                    case 'updateHighlightComment':
                        await this._updateHighlightComment(msg.uriStr, Number(msg.index), msg.comment || '');
                        break;
                    case 'jumpToHighlight':
                        await this._jumpToRange(msg.uriStr, msg.startLine, msg.startChar, msg.endLine, msg.endChar);
                        break;
                    case 'jumpToRule':
                        await this._jumpToRule(msg.range);
                        break;
                    case 'editMappingRow':
                        await vscode.commands.executeCommand('lamb-toolsuite.openMappingRowEditor', {
                            alias: this._sessionManager.alias,
                            tableIdx: Number(msg.tableIdx),
                            ruleId: msg.ruleId
                        });
                        break;
                    case 'addMissingRule':
                        await vscode.commands.executeCommand('lamb-toolsuite.openMappingRowEditor', {
                            alias: this._sessionManager.alias,
                            mode: 'add'
                        });
                        break;
                }
            } catch (err) {
                vscode.window.showErrorMessage(`LAMB Review Error: ${err.message}`);
            }
        });
    }

    _getActiveHighlightsTargetUri() {
        if (!this._sessionManager.isActive) return null;
        return this._sessionManager.previewFileUri;
    }

    _getHighlightsForSession() {
        if (!this._sessionManager.isActive) return { uriStr: '', records: [] };
        const previewUri = this._sessionManager.previewFileUri;
        const origUri = this._sessionManager.originalFileUri;
        const previewStr = previewUri ? previewUri.toString() : '';
        const origStr = origUri ? origUri.toString() : '';

        const previewRecords = previewStr ? (this._context.workspaceState.get(`lamb.highlights.${previewStr}`) || []) : [];
        if (previewRecords.length > 0) {
            return { uriStr: previewStr, records: previewRecords };
        }
        const origRecords = origStr ? (this._context.workspaceState.get(`lamb.highlights.${origStr}`) || []) : [];
        if (origRecords.length > 0) {
            return { uriStr: origStr, records: origRecords };
        }
        return { uriStr: previewStr || origStr, records: [] };
    }

    async _clearSessionHighlights() {
        if (!this._sessionManager.isActive) return;
        const ws = this._context.workspaceState;
        if (this._sessionManager.previewFileUri) {
            await ws.update(`lamb.highlights.${this._sessionManager.previewFileUri.toString()}`, undefined);
        }
        if (this._sessionManager.originalFileUri) {
            await ws.update(`lamb.highlights.${this._sessionManager.originalFileUri.toString()}`, undefined);
        }
        if (this._handlers && this._handlers.refreshDecorations) {
            this._handlers.refreshDecorations();
        }
        this.refresh();
    }

    async _deleteHighlightAt(uriStr, index) {
        if (!uriStr) return;
        const key = `lamb.highlights.${uriStr}`;
        const records = this._context.workspaceState.get(key) || [];
        if (index >= 0 && index < records.length) {
            records.splice(index, 1);
            await this._context.workspaceState.update(key, records.length > 0 ? records : undefined);
            if (this._handlers && this._handlers.refreshDecorations) {
                this._handlers.refreshDecorations();
            }
            this.refresh();
        }
    }

    async _updateHighlightComment(uriStr, index, comment) {
        if (!uriStr) return;
        const key = `lamb.highlights.${uriStr}`;
        const records = this._context.workspaceState.get(key) || [];
        if (index >= 0 && index < records.length) {
            records[index] = { ...records[index], comment: String(comment || '') };
            await this._context.workspaceState.update(key, records);
            if (this._handlers && this._handlers.refreshDecorations) {
                this._handlers.refreshDecorations();
            }
        }
    }

    async _jumpToRange(uriStr, startLine, startChar, endLine, endChar) {
        const targetUri = uriStr ? vscode.Uri.parse(uriStr) : this._getActiveHighlightsTargetUri();
        if (!targetUri) return;
        const editor = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === targetUri.toString())
            || await vscode.window.showTextDocument(targetUri, { preview: false });
        const range = new vscode.Range(
            new vscode.Position(Math.max(0, startLine || 0), Math.max(0, startChar || 0)),
            new vscode.Position(Math.max(0, endLine || startLine || 0), Math.max(0, endChar || 0))
        );
        editor.selection = new vscode.Selection(range.start, range.end);
        editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
    }

    async _jumpToRule(rng) {
        if (!rng || !this._sessionManager.previewFileUri) return;
        const sLine = Math.max(0, (rng.start_line || 1) - 1);
        const sChar = Math.max(0, (rng.start_column || 1) - 1);
        const eLine = Math.max(sLine, (rng.end_line || sLine + 1) - 1);
        const eChar = Math.max(0, rng.end_column !== undefined ? rng.end_column - 1 : 0);
        await this._jumpToRange(this._sessionManager.previewFileUri.toString(), sLine, sChar, eLine, eChar);
    }

    refresh() {
        if (!this._view) return;
        const mgr = this._sessionManager;
        if (!mgr.isActive) {
            this._view.webview.postMessage({ command: 'state', payload: { active: false } });
            return;
        }

        const curr = mgr.currentIteration;
        const { uriStr, records } = this._getHighlightsForSession();
        const ruleScores = (curr && Array.isArray(curr.ruleScores) ? curr.ruleScores : [])
            .map(rs => ({
                ...rs,
                rowIds: extractTableIdxList(rs)
            }))
            .sort((a, b) => (a.score || 0) - (b.score || 0));

        const payload = {
            active: true,
            fileName: path.basename(mgr.originalFileUri.fsPath),
            alias: mgr.alias,
            language: mgr.language || (curr && curr.auditTrail && curr.auditTrail.language) || 'auto',
            migrationScope: mgr.migrationScope,
            isRunning: mgr.isRunning,
            diffBaseline: mgr.diffBaseline,
            hasMultipleIterations: mgr.hasMultipleIterations,
            currentIndex: mgr.currentIndex,
            iterations: mgr.iterations.map((it, idx) => ({
                index: idx,
                iteration: it.iteration,
                score: it.confidence && typeof it.confidence.score === 'number' ? it.confidence.score : null,
                comments: it.comments,
                highlightCount: (it.highlights || []).length,
                updatedTableIdxs: it.updatedTableIdxs || []
            })),
            confidence: curr ? curr.confidence : {},
            draftComments: mgr.draftComments,
            pendingUpdatedCount: mgr.pendingUpdatedTableIdxs.size,
            editedTableIdxs: Array.from(mgr.sessionEditedTableIdxs),
            deletedTableIdxs: Array.from(mgr.deletedTableIdxs),
            highlightsUri: uriStr,
            highlights: records,
            rules: ruleScores
        };

        this._view.webview.postMessage({ command: 'state', payload });
    }

    _getHtml(webview) {
        const nonce = getNonce();
        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
    * { box-sizing: border-box; }
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 10px; font-size: 12px; }
    .muted { color: var(--vscode-descriptionForeground); font-size: 11px; }
    .empty-state { display: flex; flex-direction: column; gap: 8px; padding: 12px 4px; }
    .card { border: 1px solid var(--vscode-widget-border); border-radius: 4px; padding: 8px; margin-bottom: 10px; background: var(--vscode-editorWidget-background, transparent); }
    .row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .between { justify-content: space-between; }
    .col { display: flex; flex-direction: column; gap: 6px; }
    .title { font-weight: bold; font-size: 12px; }
    .section-label { font-weight: bold; font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px; color: var(--vscode-descriptionForeground); margin-bottom: 4px; }
    button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 5px 9px; border-radius: 2px; cursor: pointer; font-size: 11px; font-weight: 600; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
    .btn-secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .btn-danger { background: var(--vscode-errorForeground, #c93c37); color: #fff; }
    .btn-sm { padding: 2px 6px; font-size: 10px; }
    select, input[type="text"], textarea {
        width: 100%; background: var(--vscode-input-background); color: var(--vscode-input-foreground);
        border: 1px solid var(--vscode-input-border); padding: 5px 6px; border-radius: 2px; font-family: inherit; font-size: 12px;
    }
    textarea { resize: vertical; min-height: 64px; }
    .badge { display: inline-block; padding: 1px 6px; border-radius: 10px; font-size: 10px; font-weight: bold; }
    .badge-high { background: rgba(40,167,69,0.22); color: #4ec970; border: 1px solid rgba(40,167,69,0.5); }
    .badge-med { background: rgba(255,193,7,0.22); color: #f0b429; border: 1px solid rgba(255,193,7,0.5); }
    .badge-low { background: rgba(220,53,69,0.22); color: #f47067; border: 1px solid rgba(220,53,69,0.5); }
    .badge-info { background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
    .sev-critical { border-left: 3px solid #f44336; }
    .sev-warning { border-left: 3px solid #ffb300; }
    .sev-info { border-left: 3px solid #28a745; }
    .sev-dontTouch, .sev-dont_touch { border-left: 3px solid #00cccc; }
    .list-item { border: 1px solid var(--vscode-widget-border); border-radius: 3px; padding: 6px; margin-bottom: 6px; }
    pre.snippet { margin: 4px 0; padding: 4px; background: var(--vscode-textCodeBlock-background); border-radius: 2px; font-family: var(--vscode-editor-font-family); font-size: 11px; overflow-x: auto; white-space: pre-wrap; max-height: 60px; }
    .actions-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .full-width { grid-column: 1 / -1; }
    details summary { cursor: pointer; font-size: 11px; font-weight: 600; }
</style>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
let currentState = { active: false };
let ruleFilter = 'all';

function esc(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function scoreBadgeClass(score) {
    if (score >= 0.85) return 'badge-high';
    if (score >= 0.60) return 'badge-med';
    return 'badge-low';
}

function renderEmpty() {
    document.getElementById('app').innerHTML = \`
        <div class="empty-state">
            <div class="title">No Active Migration Review</div>
            <div class="muted">Start a migration from any open file to iterate with highlights, developer comments, and live mapping table edits.</div>
            <button id="btn_migrate_active">Migrate Active File</button>
            <button class="btn-secondary" id="btn_open_editor">Open Mapping Table Editor</button>
        </div>
    \`;
    document.getElementById('btn_migrate_active').addEventListener('click', () => vscode.postMessage({ command: 'migrateActive' }));
    document.getElementById('btn_open_editor').addEventListener('click', () => vscode.postMessage({ command: 'openMappingEditor' }));
}

function renderActive(st) {
    const conf = st.confidence || {};
    const gScore = typeof conf.score === 'number' ? conf.score : 0;
    const iterOpts = (st.iterations || []).map(it => {
        const pct = it.score !== null ? \` (\${(it.score * 100).toFixed(0)}%)\` : '';
        return \`<option value="\${it.index}" \${it.index === st.currentIndex ? 'selected' : ''}>Iteration \${it.iteration}\${pct}</option>\`;
    }).join('');

    const pendingTag = st.pendingUpdatedCount > 0 ? \` (\${st.pendingUpdatedCount} rule edit\${st.pendingUpdatedCount > 1 ? 's' : ''})\` : '';

    const historyItems = (st.iterations || []).filter(it => it.comments || it.highlightCount > 0 || (it.updatedTableIdxs && it.updatedTableIdxs.length > 0)).map(it => {
        const parts = [];
        if (it.comments) parts.push(\`Comment: "\${esc(it.comments)}"\`);
        if (it.highlightCount > 0) parts.push(\`\${it.highlightCount} highlight(s)\`);
        if (it.updatedTableIdxs && it.updatedTableIdxs.length > 0) parts.push(\`Updated rows: #\${it.updatedTableIdxs.join(', #')}\`);
        return \`<div class="muted"><strong>Iter \${it.iteration}:</strong> \${parts.join(' · ')}</div>\`;
    }).join('');

    const highlightsHtml = (st.highlights || []).length === 0
        ? '<div class="muted">No highlights on preview/source yet. Select code and run "Highlight with LAMB...".</div>'
        : (st.highlights || []).map((h, idx) => \`
            <div class="list-item sev-\${esc(h.severity)}">
                <div class="row between">
                    <span class="badge badge-info">\${esc(h.severity)} L\${h.startLine + 1}:\${h.startChar + 1}-L\${h.endLine + 1}:\${h.endChar + 1}</span>
                    <div class="row">
                        <button class="btn-secondary btn-sm hl-jump" data-idx="\${idx}">Jump</button>
                        <button class="btn-danger btn-sm hl-del" data-idx="\${idx}">Delete</button>
                    </div>
                </div>
                <pre class="snippet">\${esc((h.code || '').slice(0, 160))}</pre>
                <input type="text" class="hl-note" data-idx="\${idx}" value="\${esc(h.comment || '')}" placeholder="Optional note for this highlight..." />
            </div>
        \`).join('');

    const filteredRules = (st.rules || []).filter(r => {
        if (ruleFilter === 'flagged') return (r.score || 0) < 0.85;
        if (ruleFilter === 'low') return (r.score || 0) < 0.60;
        return true;
    });

    const rulesHtml = filteredRules.length === 0
        ? '<div class="muted">No matching applied rules in this view.</div>'
        : filteredRules.map(r => {
            const pct = ((r.score || 0) * 100).toFixed(0);
            const leftover = (r.diagnostics && r.diagnostics.leftover_legacy_symbols) || [];
            const rowBtns = (r.rowIds || []).map(id => {
                const edited = (st.editedTableIdxs || []).includes(id) ? ' *' : '';
                const deleted = (st.deletedTableIdxs || []).includes(id);
                return deleted
                    ? \`<span class="badge badge-low">Row #\${id} deleted</span>\`
                    : \`<button class="btn-secondary btn-sm rule-edit-row" data-row="\${id}" data-rule="\${r.rule_id}">Edit Row #\${id}\${edited}</button>\`;
            }).join(' ');
            const rangeText = r.range ? \`L\${r.range.start_line}-\${r.range.end_line}\` : '';
            return \`
                <div class="list-item">
                    <div class="row between">
                        <div class="row">
                            <strong>Rule #\${r.rule_id}</strong>
                            <span class="badge \${scoreBadgeClass(r.score || 0)}">\${pct}%</span>
                            <span class="muted">\${esc(rangeText)}</span>
                        </div>
                        <button class="btn-secondary btn-sm rule-jump" data-rule="\${r.rule_id}">Jump</button>
                    </div>
                    <div class="muted">\${esc(r.operations || '')} · \${esc(r.status || '')}</div>
                    \${leftover.length > 0 ? \`<div class="muted" style="color:#f47067;">Leftover: \${esc(leftover.join(', '))}</div>\` : ''}
                    <div class="row" style="margin-top:4px;">\${rowBtns}</div>
                </div>
            \`;
        }).join('');

    document.getElementById('app').innerHTML = \`
        <div class="card col">
            <div class="row between">
                <div class="title">\${esc(st.fileName)}</div>
                <span class="badge \${scoreBadgeClass(gScore)}">\${(gScore * 100).toFixed(1)}% (\${esc(conf.level || 'N/A')})</span>
            </div>
            <div class="muted">Alias: <strong>\${esc(st.alias)}</strong> · Lang: \${esc(st.language)} · Scope: \${esc(st.migrationScope)}</div>
            <div class="row">
                <select id="sel_iter" style="flex:1;">\${iterOpts}</select>
                <button class="btn-secondary btn-sm" id="btn_toggle_diff" \${st.hasMultipleIterations ? '' : 'disabled'} title="Toggle Original vs Previous iteration baseline">
                    \${st.diffBaseline === 'previous' ? 'Prev ↔ Preview' : 'Orig ↔ Preview'}
                </button>
            </div>
        </div>

        <div class="card col">
            <div class="section-label">Developer Comments (Next Iteration)</div>
            <textarea id="txt_comments" placeholder="Explain what to fix, revert, or refine in the next pass...">\${esc(st.draftComments || '')}</textarea>
            \${historyItems ? \`<details><summary>Prior Iteration Feedback</summary><div class="col" style="margin-top:4px;">\${historyItems}</div></details>\` : ''}
            <div class="actions-grid" style="margin-top:4px;">
                \${st.isRunning
                    ? '<button class="btn-danger full-width" id="btn_cancel">Cancel Running Migration</button>'
                    : \`<button class="full-width" id="btn_remigrate">Re-migrate with LAMB\${esc(pendingTag)}</button>\`}
                <button class="btn-secondary" id="btn_accept" \${st.isRunning ? 'disabled' : ''}>Accept Changes</button>
                <button class="btn-danger" id="btn_discard" \${st.isRunning ? 'disabled' : ''}>Discard Changes</button>
            </div>
        </div>

        <div class="card col">
            <div class="row between">
                <div class="section-label" style="margin:0;">Active Highlights (\${(st.highlights || []).length})</div>
                <div class="row">
                    <button class="btn-secondary btn-sm" id="btn_add_hl">+ Selection</button>
                    <button class="btn-secondary btn-sm" id="btn_clear_hl">Clear</button>
                </div>
            </div>
            \${highlightsHtml}
        </div>

        <div class="card col">
            <div class="row between">
                <div class="section-label" style="margin:0;">Applied Rules (\${(st.rules || []).length})</div>
                <div class="row">
                    <select id="sel_rule_filter" style="width:auto; padding:2px 4px; font-size:10px;">
                        <option value="all" \${ruleFilter === 'all' ? 'selected' : ''}>All</option>
                        <option value="flagged" \${ruleFilter === 'flagged' ? 'selected' : ''}>&lt; 85%</option>
                        <option value="low" \${ruleFilter === 'low' ? 'selected' : ''}>&lt; 60%</option>
                    </select>
                    <button class="btn-secondary btn-sm" id="btn_add_rule">+ Missing Rule</button>
                </div>
            </div>
            \${rulesHtml}
        </div>
    \`;

    document.getElementById('sel_iter').addEventListener('change', e => {
        vscode.postMessage({ command: 'switchIteration', index: Number(e.target.value) });
    });
    document.getElementById('btn_toggle_diff').addEventListener('click', () => {
        vscode.postMessage({ command: 'toggleDiffBaseline' });
    });
    const txt = document.getElementById('txt_comments');
    txt.addEventListener('input', () => {
        vscode.postMessage({ command: 'updateDraftComments', comments: txt.value });
    });
    const btnRemigrate = document.getElementById('btn_remigrate');
    if (btnRemigrate) {
        btnRemigrate.addEventListener('click', () => {
            vscode.postMessage({ command: 'remigrate', comments: txt.value });
        });
    }
    const btnCancel = document.getElementById('btn_cancel');
    if (btnCancel) {
        btnCancel.addEventListener('click', () => vscode.postMessage({ command: 'cancelRun' }));
    }
    document.getElementById('btn_accept').addEventListener('click', () => vscode.postMessage({ command: 'accept' }));
    document.getElementById('btn_discard').addEventListener('click', () => vscode.postMessage({ command: 'discard' }));
    document.getElementById('btn_add_hl').addEventListener('click', () => vscode.postMessage({ command: 'addHighlight' }));
    document.getElementById('btn_clear_hl').addEventListener('click', () => vscode.postMessage({ command: 'clearHighlights' }));
    document.getElementById('btn_add_rule').addEventListener('click', () => vscode.postMessage({ command: 'addMissingRule' }));
    document.getElementById('sel_rule_filter').addEventListener('change', e => {
        ruleFilter = e.target.value;
        renderActive(currentState);
    });

    document.querySelectorAll('.hl-jump').forEach(btn => {
        btn.addEventListener('click', () => {
            const h = st.highlights[Number(btn.dataset.idx)];
            if (h) vscode.postMessage({ command: 'jumpToHighlight', uriStr: st.highlightsUri, ...h });
        });
    });
    document.querySelectorAll('.hl-del').forEach(btn => {
        btn.addEventListener('click', () => {
            vscode.postMessage({ command: 'deleteHighlight', uriStr: st.highlightsUri, index: Number(btn.dataset.idx) });
        });
    });
    document.querySelectorAll('.hl-note').forEach(inp => {
        inp.addEventListener('change', () => {
            vscode.postMessage({
                command: 'updateHighlightComment',
                uriStr: st.highlightsUri,
                index: Number(inp.dataset.idx),
                comment: inp.value
            });
        });
    });
    document.querySelectorAll('.rule-jump').forEach(btn => {
        btn.addEventListener('click', () => {
            const rule = (st.rules || []).find(r => String(r.rule_id) === btn.dataset.rule);
            if (rule && rule.range) vscode.postMessage({ command: 'jumpToRule', range: rule.range });
        });
    });
    document.querySelectorAll('.rule-edit-row').forEach(btn => {
        btn.addEventListener('click', () => {
            vscode.postMessage({ command: 'editMappingRow', tableIdx: Number(btn.dataset.row), ruleId: Number(btn.dataset.rule) });
        });
    });
}

window.addEventListener('message', event => {
    const msg = event.data;
    if (msg.command === 'state') {
        currentState = msg.payload || { active: false };
        if (currentState.active) {
            renderActive(currentState);
        } else {
            renderEmpty();
        }
    }
});

renderEmpty();
vscode.postMessage({ command: 'ready' });
</script>
</body>
</html>`;
    }
}

module.exports = MigrationReviewProvider;
