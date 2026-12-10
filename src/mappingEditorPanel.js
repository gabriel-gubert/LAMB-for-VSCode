const vscode = require('vscode');
const registryService = require('./registryService');
const { extractTableIdxList } = require('./hitlHelpers');

function getNonce() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let text = '';
    for (let i = 0; i < 32; i++) {
        text += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return text;
}

class MappingEditorPanel {
    constructor(extensionUri, outputChannel, sessionManager, onRemigrateNow) {
        this._extensionUri = extensionUri;
        this._outputChannel = outputChannel;
        this._sessionManager = sessionManager;
        this._onRemigrateNow = onRemigrateNow;
        this._panel = null;
        this._searchSeq = 0;
        this._state = {
            alias: '',
            aliases: [],
            aliasInfo: null,
            activeTab: 'search',
            searchQuery: '',
            searchField: 'all',
            searchComplexity: '',
            searchOffset: 0,
            searchLimit: 50,
            searchResult: { total: 0, rows: [] },
            appliedRulesData: [],
            selectedRow: null,
            editorMode: 'edit', // 'edit' | 'add'
            revisions: [],
            showRevisions: false,
            statusMessage: ''
        };

        this._sessionManager.onDidChangeSession(() => {
            if (this._panel) {
                this._refreshActiveSessionRules().then(() => this._postState());
            }
        });
    }

    async open(opts = {}) {
        const { alias, tableIdx, mode } = opts;

        if (!this._panel) {
            this._panel = vscode.window.createWebviewPanel(
                'lamb-toolsuite.mappingEditor',
                'LAMB Mapping Table Editor',
                vscode.ViewColumn.One,
                { enableScripts: true, retainContextWhenHidden: true }
            );
            this._panel.webview.html = this._getHtml(this._panel.webview);
            this._panel.onDidDispose(() => {
                this._panel = null;
            });
            this._panel.webview.onDidReceiveMessage(msg => this._handleMessage(msg));
        } else {
            this._panel.reveal(vscode.ViewColumn.One);
        }

        const aliases = await registryService.listAliases(this._outputChannel);
        this._state.aliases = aliases;

        const targetAlias = alias
            || (this._sessionManager.isActive ? this._sessionManager.alias : '')
            || this._state.alias
            || (aliases[0] ? aliases[0].alias : '');

        this._state.alias = targetAlias;

        if (this._sessionManager.isActive && !tableIdx && mode !== 'add') {
            this._state.activeTab = 'applied';
        }

        if (targetAlias) {
            await this._loadAliasData(targetAlias);
        }

        if (mode === 'add') {
            this._state.editorMode = 'add';
            this._state.selectedRow = {
                old_namespace: '',
                old_class_interface: '',
                old_member: '',
                old_signature: '',
                new_namespace: '',
                new_class_interface: '',
                new_member: '',
                new_signature: '',
                complexity: '1:1',
                additional_notes: ''
            };
        } else if (Number.isInteger(tableIdx) && targetAlias) {
            const rows = await registryService.getRows(targetAlias, [tableIdx], this._outputChannel);
            if (rows.length > 0) {
                this._state.editorMode = 'edit';
                this._state.selectedRow = rows[0];
            } else {
                this._state.statusMessage = `Row #${tableIdx} was not found (it may have been deleted).`;
            }
        }

        this._postState();
    }

    async _loadAliasData(alias) {
        if (!alias) return;
        this._state.aliasInfo = await registryService.getAliasInfo(alias, this._outputChannel);
        await this._refreshActiveSessionRules();
        await this._runSearch(0);
    }

    async _refreshActiveSessionRules() {
        const mgr = this._sessionManager;
        if (!mgr.isActive || mgr.alias !== this._state.alias || !mgr.currentIteration) {
            this._state.appliedRulesData = [];
            return;
        }
        const ruleScores = mgr.currentIteration.ruleScores || [];
        const allIds = Array.from(new Set(ruleScores.flatMap(rs => extractTableIdxList(rs))));
        const rows = allIds.length > 0 ? await registryService.getRows(this._state.alias, allIds, this._outputChannel) : [];
        const rowMap = new Map(rows.map(r => [r.table_idx, r]));
        this._state.appliedRulesData = ruleScores.map(rs => ({
            rule_id: rs.rule_id,
            score: rs.score,
            status: rs.status,
            operations: rs.operations,
            input_snippet: rs.input_snippet,
            output_snippet: rs.output_snippet,
            rowIds: extractTableIdxList(rs),
            rows: extractTableIdxList(rs).map(id => rowMap.get(id)).filter(Boolean)
        }));
    }

    async _runSearch(offset = 0) {
        if (!this._state.alias) return;
        this._state.searchOffset = Math.max(0, offset);
        this._state.searchResult = await registryService.searchRows(
            this._state.alias,
            {
                query: this._state.searchQuery,
                field: this._state.searchField,
                complexity: this._state.searchComplexity,
                offset: this._state.searchOffset,
                limit: this._state.searchLimit
            },
            this._outputChannel
        );
    }

    _postState() {
        if (!this._panel) return;
        this._panel.webview.postMessage({
            command: 'state',
            payload: {
                ...this._state,
                sessionActive: this._sessionManager.isActive,
                sessionAlias: this._sessionManager.alias
            }
        });
    }

    async _handleMessage(msg) {
        try {
            switch (msg.command) {
                case 'ready':
                    this._postState();
                    break;
                case 'selectAlias':
                    this._state.alias = msg.alias;
                    this._state.selectedRow = null;
                    this._state.statusMessage = '';
                    await this._loadAliasData(msg.alias);
                    this._postState();
                    break;
                case 'switchTab':
                    this._state.activeTab = msg.tab;
                    this._postState();
                    break;
                case 'search': {
                    const seq = ++this._searchSeq;
                    this._state.searchQuery = msg.query || '';
                    this._state.searchField = msg.field || 'all';
                    this._state.searchComplexity = msg.complexity || '';
                    await this._runSearch(Number(msg.offset || 0));
                    if (seq !== this._searchSeq) {
                        break;
                    }
                    if (this._panel) {
                        this._panel.webview.postMessage({
                            command: 'searchResults',
                            payload: {
                                searchResult: this._state.searchResult,
                                searchOffset: this._state.searchOffset,
                                searchLimit: this._state.searchLimit,
                                searchField: this._state.searchField,
                                searchComplexity: this._state.searchComplexity
                            }
                        });
                    }
                    break;
                }
                case 'selectRow': {
                    const rows = await registryService.getRows(this._state.alias, [Number(msg.tableIdx)], this._outputChannel);
                    if (rows.length > 0) {
                        this._state.editorMode = 'edit';
                        this._state.selectedRow = rows[0];
                        this._state.statusMessage = '';
                    }
                    this._postState();
                    break;
                }
                case 'startAddRow':
                    this._state.editorMode = 'add';
                    this._state.selectedRow = {
                        old_namespace: '', old_class_interface: '', old_member: '', old_signature: '',
                        new_namespace: '', new_class_interface: '', new_member: '', new_signature: '',
                        complexity: '1:1', additional_notes: ''
                    };
                    this._state.statusMessage = '';
                    this._postState();
                    break;
                case 'duplicateRow': {
                    if (!this._state.selectedRow) break;
                    const copy = { ...this._state.selectedRow };
                    delete copy.table_idx;
                    this._state.editorMode = 'add';
                    this._state.selectedRow = copy;
                    this._state.statusMessage = 'Duplicating row as new entry (unsaved).';
                    this._postState();
                    break;
                }
                case 'saveRow': {
                    const { fields, note, remigrateAfter } = msg;
                    if (!this._state.alias) break;
                    if (this._state.editorMode === 'add') {
                        const res = await registryService.addRow(this._state.alias, fields, note || 'Added via VS Code Editor', this._outputChannel);
                        this._state.editorMode = 'edit';
                        this._state.selectedRow = res.row;
                        this._state.statusMessage = `Added Row #${res.table_idx}.`;
                        if (this._sessionManager.isActive && this._sessionManager.alias === this._state.alias) {
                            this._sessionManager.onMappingRowAdded(res.table_idx);
                        }
                    } else {
                        const rowId = Number(msg.tableIdx);
                        const res = await registryService.updateRow(this._state.alias, rowId, fields, note || 'Edited via VS Code Editor', this._outputChannel);
                        this._state.selectedRow = res.after;
                        this._state.statusMessage = `Saved Row #${res.table_idx}.`;
                        if (this._sessionManager.isActive && this._sessionManager.alias === this._state.alias) {
                            this._sessionManager.onMappingRowUpdated(res.table_idx);
                        }
                    }
                    await this._loadAliasData(this._state.alias);
                    this._postState();
                    if (remigrateAfter && this._onRemigrateNow) {
                        await this._onRemigrateNow();
                    }
                    break;
                }
                case 'deleteRow': {
                    const rowId = Number(msg.tableIdx);
                    const confirm = await vscode.window.showWarningMessage(
                        `Delete mapping Row #${rowId} from '${this._state.alias}'? (You can undo this via Undo Last Edit.)`,
                        { modal: true },
                        'Delete Row'
                    );
                    if (confirm !== 'Delete Row') break;
                    await registryService.deleteRow(this._state.alias, rowId, msg.note || 'Deleted via VS Code Editor', this._outputChannel);
                    this._state.selectedRow = null;
                    this._state.statusMessage = `Deleted Row #${rowId}.`;
                    if (this._sessionManager.isActive && this._sessionManager.alias === this._state.alias) {
                        this._sessionManager.onMappingRowDeleted(rowId);
                    }
                    await this._loadAliasData(this._state.alias);
                    this._postState();
                    break;
                }
                case 'undoLastEdit': {
                    if (!this._state.alias) break;
                    const res = await registryService.undoLastRevision(this._state.alias, this._outputChannel);
                    this._state.selectedRow = res.restored_row || null;
                    this._state.editorMode = 'edit';
                    this._state.statusMessage = `Undid ${res.reverted_action} on Row #${res.row_id}.`;
                    if (this._sessionManager.isActive && this._sessionManager.alias === this._state.alias) {
                        this._sessionManager.onMappingUndo(res);
                    }
                    await this._loadAliasData(this._state.alias);
                    if (this._state.showRevisions) {
                        this._state.revisions = await registryService.listRevisions(this._state.alias, 30, this._outputChannel);
                    }
                    this._postState();
                    break;
                }
                case 'toggleRevisions': {
                    this._state.showRevisions = !this._state.showRevisions;
                    if (this._state.showRevisions && this._state.alias) {
                        this._state.revisions = await registryService.listRevisions(this._state.alias, 30, this._outputChannel);
                    }
                    this._postState();
                    break;
                }
                case 'cloneAlias': {
                    if (!this._state.alias) break;
                    const newAlias = await vscode.window.showInputBox({
                        prompt: `Clone '${this._state.alias}' to new alias name`,
                        value: `${this._state.alias}_custom`
                    });
                    if (!newAlias || !newAlias.trim()) break;
                    await registryService.cloneAlias(this._state.alias, newAlias.trim(), false, this._outputChannel);
                    this._state.aliases = await registryService.listAliases(this._outputChannel);
                    this._state.alias = newAlias.trim();
                    await this._loadAliasData(this._state.alias);
                    this._state.statusMessage = `Cloned to '${this._state.alias}'.`;
                    this._postState();
                    break;
                }
                case 'importJson': {
                    const uris = await vscode.window.showOpenDialog({
                        canSelectMany: false,
                        filters: { JSON: ['json'] },
                        openLabel: 'Import Mapping JSON'
                    });
                    if (!uris || !uris[0]) break;
                    const aliasInput = await vscode.window.showInputBox({
                        prompt: 'Enter alias name for imported mapping table',
                        value: this._state.alias || ''
                    });
                    if (!aliasInput || !aliasInput.trim()) break;
                    await registryService.importJsonFile(aliasInput.trim(), uris[0].fsPath, { overwrite: true }, this._outputChannel);
                    this._state.aliases = await registryService.listAliases(this._outputChannel);
                    this._state.alias = aliasInput.trim();
                    await this._loadAliasData(this._state.alias);
                    this._state.statusMessage = `Imported '${this._state.alias}'.`;
                    this._postState();
                    break;
                }
                case 'exportJson': {
                    if (!this._state.alias) break;
                    const uri = await vscode.window.showSaveDialog({
                        defaultUri: vscode.Uri.file(`${this._state.alias}.json`),
                        filters: { JSON: ['json'] },
                        saveLabel: 'Export Mapping JSON'
                    });
                    if (!uri) break;
                    const res = await registryService.exportJsonFile(this._state.alias, uri.fsPath, this._outputChannel);
                    this._state.statusMessage = `Exported ${res.exported_rows} rows to ${res.output_path}.`;
                    this._postState();
                    break;
                }
            }
        } catch (err) {
            vscode.window.showErrorMessage(`LAMB Mapping Editor Error: ${err.message}`);
        }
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
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 12px; font-size: 12px; margin: 0; }
    .toolbar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; padding-bottom: 10px; border-bottom: 1px solid var(--vscode-widget-border); margin-bottom: 10px; }
    .layout { display: grid; grid-template-columns: 1.15fr 1fr; gap: 12px; align-items: start; }
    @media (max-width: 900px) { .layout { grid-template-columns: 1fr; } }
    .panel { border: 1px solid var(--vscode-widget-border); border-radius: 4px; padding: 10px; }
    .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .between { justify-content: space-between; }
    .col { display: flex; flex-direction: column; gap: 6px; }
    .muted { color: var(--vscode-descriptionForeground); font-size: 11px; }
    button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 5px 10px; border-radius: 2px; cursor: pointer; font-size: 11px; font-weight: 600; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
    .btn-secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .btn-danger { background: var(--vscode-errorForeground, #c93c37); color: #fff; }
    .btn-tab { background: transparent; color: var(--vscode-foreground); border-bottom: 2px solid transparent; border-radius: 0; padding: 6px 10px; }
    .btn-tab.active { border-bottom-color: var(--vscode-focusBorder); font-weight: bold; }
    input[type="text"], select, textarea {
        width: 100%; background: var(--vscode-input-background); color: var(--vscode-input-foreground);
        border: 1px solid var(--vscode-input-border); padding: 5px 6px; border-radius: 2px; font-family: inherit; font-size: 12px;
    }
    textarea { resize: vertical; min-height: 70px; }
    label { font-size: 10px; text-transform: uppercase; font-weight: bold; color: var(--vscode-descriptionForeground); display: block; margin-bottom: 2px; }
    .modified label { color: #f0b429; }
    .modified input, .modified select, .modified textarea { border-color: #f0b429; }
    .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .table-row { border: 1px solid var(--vscode-widget-border); border-radius: 3px; padding: 6px 8px; margin-bottom: 6px; cursor: pointer; }
    .table-row:hover { background: var(--vscode-list-hoverBackground); }
    .table-row.selected { border-color: var(--vscode-focusBorder); background: var(--vscode-list-activeSelectionBackground, rgba(100,150,255,0.12)); }
    .badge { display: inline-block; padding: 1px 6px; border-radius: 10px; font-size: 10px; font-weight: bold; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
    .status-banner { padding: 6px 8px; border-radius: 3px; background: var(--vscode-textBlockQuote-background); border-left: 3px solid var(--vscode-focusBorder); margin-bottom: 8px; font-size: 11px; }
    code { font-family: var(--vscode-editor-font-family); font-size: 11px; }
</style>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
let st = null;
let formValues = {};
let searchDebounce = null;

function esc(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function syncFormFromState() {
    const r = (st && st.selectedRow) || {};
    formValues = {
        old_namespace: r.old_namespace || '',
        old_class_interface: r.old_class_interface || '',
        old_member: r.old_member || '',
        old_signature: r.old_signature || '',
        new_namespace: r.new_namespace || '',
        new_class_interface: r.new_class_interface || '',
        new_member: r.new_member || '',
        new_signature: r.new_signature || '',
        complexity: r.complexity || '',
        additional_notes: r.additional_notes || '',
        note: ''
    };
}

function fmtSym(ns, cls, mem) {
    return [ns, cls, mem].filter(Boolean).join('.') || '<empty>';
}

function triggerSearch(offset = 0) {
    const inp = document.getElementById('inp_search');
    const selField = document.getElementById('sel_field');
    const selComp = document.getElementById('sel_comp_filter');
    if (!inp || !selField || !selComp) return;
    if (st) {
        st.searchQuery = inp.value;
        st.searchField = selField.value;
        st.searchComplexity = selComp.value;
    }
    vscode.postMessage({
        command: 'search',
        query: inp.value,
        field: selField.value,
        complexity: selComp.value,
        offset
    });
}

function buildSearchResultsHtml() {
    const sr = (st && st.searchResult) || { total: 0, rows: [] };
    const rowsList = (sr.rows || []).map(r => \`
        <div class="table-row \${st.selectedRow && st.selectedRow.table_idx === r.table_idx ? 'selected' : ''}" data-row="\${r.table_idx}">
            <div class="row between">
                <strong>Row #\${r.table_idx}</strong>
                <span class="badge">\${esc(r.complexity || 'UNSET')}</span>
            </div>
            <div><code>\${esc(fmtSym(r.old_namespace, r.old_class_interface, r.old_member))}</code> → <code>\${esc(fmtSym(r.new_namespace, r.new_class_interface, r.new_member))}</code></div>
            \${r.additional_notes ? \`<div class="muted">\${esc(r.additional_notes.slice(0, 100))}</div>\` : ''}
        </div>
    \`).join('');

    const limit = (st && st.searchLimit) || 50;
    const offset = (st && st.searchOffset) || 0;
    const totalPages = Math.max(1, Math.ceil((sr.total || 0) / limit));
    const currPage = Math.floor(offset / limit) + 1;

    return \`
        <div class="row between muted" style="margin-bottom:8px;">
            <span>Showing \${(sr.rows || []).length} of \${sr.total || 0} matching rows</span>
            <div class="row">
                <button class="btn-secondary" id="btn_prev_page" \${offset <= 0 ? 'disabled' : ''}>Prev</button>
                <span>Page \${currPage} / \${totalPages}</span>
                <button class="btn-secondary" id="btn_next_page" \${(offset + limit) >= (sr.total || 0) ? 'disabled' : ''}>Next</button>
            </div>
        </div>
        \${rowsList || '<div class="muted">No rows matched your search.</div>'}
    \`;
}

function bindSearchResultHandlers(container) {
    if (!container) return;
    const btnPrev = container.querySelector('#btn_prev_page');
    const btnNext = container.querySelector('#btn_next_page');
    if (btnPrev) {
        btnPrev.addEventListener('click', () => triggerSearch(Math.max(0, (st.searchOffset || 0) - (st.searchLimit || 50))));
    }
    if (btnNext) {
        btnNext.addEventListener('click', () => triggerSearch((st.searchOffset || 0) + (st.searchLimit || 50)));
    }
    container.querySelectorAll('.table-row').forEach(el => {
        el.addEventListener('click', () => vscode.postMessage({ command: 'selectRow', tableIdx: Number(el.dataset.row) }));
    });
}

function renderSearchResultsContainer() {
    const container = document.getElementById('search_results_container');
    if (!container || !st) return;
    container.innerHTML = buildSearchResultsHtml();
    bindSearchResultHandlers(container);
}

function captureFocusSnapshot() {
    const active = document.activeElement;
    if (!active) return null;
    const snap = {
        id: active.id || '',
        dataKey: active.dataset ? (active.dataset.key || '') : '',
        selectionStart: typeof active.selectionStart === 'number' ? active.selectionStart : null,
        selectionEnd: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
        value: typeof active.value === 'string' ? active.value : null
    };
    return (snap.id || snap.dataKey) ? snap : null;
}

function restoreFocusSnapshot(snap) {
    if (!snap) return;
    let target = snap.id ? document.getElementById(snap.id) : null;
    if (!target && snap.dataKey) {
        target = document.querySelector(\`.row-field[data-key="\${snap.dataKey}"]\`);
    }
    if (!target) return;
    if (snap.id === 'inp_search' && snap.value !== null) {
        target.value = snap.value;
    }
    target.focus();
    if (snap.selectionStart !== null && snap.selectionEnd !== null && typeof target.setSelectionRange === 'function') {
        try {
            target.setSelectionRange(snap.selectionStart, snap.selectionEnd);
        } catch (_) {}
    }
}

function render() {
    if (!st) return;
    const focusSnap = captureFocusSnapshot();
    const info = st.aliasInfo;
    const aliasOpts = (st.aliases || []).map(a =>
        \`<option value="\${esc(a.alias)}" \${a.alias === st.alias ? 'selected' : ''}>\${esc(a.alias)} (\${a.row_count})</option>\`
    ).join('');

    const revCount = info ? info.unreverted_edit_count : 0;

    let leftHtml = '';
    if (st.activeTab === 'applied') {
        if (!st.sessionActive || st.sessionAlias !== st.alias) {
            leftHtml = '<div class="muted">No active migration session for this alias. Switch to Search Mapping Table or start a migration.</div>';
        } else if ((st.appliedRulesData || []).length === 0) {
            leftHtml = '<div class="muted">No applied rules recorded in the current iteration.</div>';
        } else {
            leftHtml = (st.appliedRulesData || []).map(rule => {
                const rowsHtml = (rule.rows || []).map(r => \`
                    <div class="table-row \${st.selectedRow && st.selectedRow.table_idx === r.table_idx ? 'selected' : ''}" data-row="\${r.table_idx}">
                        <div class="row between">
                            <strong>Row #\${r.table_idx}</strong>
                            <span class="badge">\${esc(r.complexity || 'N/A')}</span>
                        </div>
                        <div><code>\${esc(fmtSym(r.old_namespace, r.old_class_interface, r.old_member))}</code> → <code>\${esc(fmtSym(r.new_namespace, r.new_class_interface, r.new_member))}</code></div>
                    </div>
                \`).join('');
                return \`
                    <div class="panel" style="margin-bottom:8px;">
                        <div class="row between">
                            <strong>Rule #\${rule.rule_id} (\${((rule.score || 0) * 100).toFixed(0)}%)</strong>
                            <span class="muted">\${esc(rule.operations || '')}</span>
                        </div>
                        <div class="muted" style="margin:4px 0;"><code>\${esc((rule.input_snippet || '').slice(0, 80))}</code> → <code>\${esc((rule.output_snippet || '').slice(0, 80))}</code></div>
                        \${rowsHtml || '<div class="muted">Referenced row(s) not found.</div>'}
                    </div>
                \`;
            }).join('');
        }
    } else {
        leftHtml = \`
            <div class="col" style="margin-bottom:8px;">
                <input type="text" id="inp_search" value="\${esc(st.searchQuery || '')}" placeholder="Search namespace, class, member, signature, notes..." />
                <div class="grid-2">
                    <select id="sel_field">
                        <option value="all" \${st.searchField === 'all' ? 'selected' : ''}>All Fields</option>
                        <option value="old" \${st.searchField === 'old' ? 'selected' : ''}>Legacy (V1) Fields</option>
                        <option value="new" \${st.searchField === 'new' ? 'selected' : ''}>Target (V2) Fields</option>
                        <option value="old_member" \${st.searchField === 'old_member' ? 'selected' : ''}>Old Member</option>
                        <option value="new_member" \${st.searchField === 'new_member' ? 'selected' : ''}>New Member</option>
                        <option value="old_class_interface" \${st.searchField === 'old_class_interface' ? 'selected' : ''}>Old Class</option>
                        <option value="new_class_interface" \${st.searchField === 'new_class_interface' ? 'selected' : ''}>New Class</option>
                        <option value="additional_notes" \${st.searchField === 'additional_notes' ? 'selected' : ''}>Additional Notes</option>
                    </select>
                    <select id="sel_comp_filter">
                        <option value="" \${st.searchComplexity === '' ? 'selected' : ''}>All Complexities</option>
                        <option value="1:1" \${st.searchComplexity === '1:1' ? 'selected' : ''}>1:1</option>
                        <option value="1:N" \${st.searchComplexity === '1:N' ? 'selected' : ''}>1:N</option>
                        <option value="N:1" \${st.searchComplexity === 'N:1' ? 'selected' : ''}>N:1</option>
                        <option value="M:N" \${st.searchComplexity === 'M:N' ? 'selected' : ''}>M:N</option>
                        <option value="AMBIGUOUS" \${st.searchComplexity === 'AMBIGUOUS' ? 'selected' : ''}>AMBIGUOUS</option>
                        <option value="DEPRECATED" \${st.searchComplexity === 'DEPRECATED' ? 'selected' : ''}>DEPRECATED</option>
                    </select>
                </div>
            </div>
            <div id="search_results_container">\${buildSearchResultsHtml()}</div>
        \`;
    }

    const fieldInput = (key, labelText, baseline) => {
        const val = formValues[key] || '';
        const isMod = st.editorMode === 'edit' && val !== (baseline || '');
        return \`
            <div class="\${isMod ? 'modified' : ''}">
                <label>\${labelText}\${isMod ? ' *' : ''}</label>
                <input type="text" class="row-field" data-key="\${key}" value="\${esc(val)}" />
            </div>
        \`;
    };

    const orig = st.selectedRow || {};
    const canRemigrate = st.sessionActive && st.sessionAlias === st.alias;
    const editorHtml = !st.selectedRow ? '<div class="muted">Select a row from the left or click "+ Add Row" to create a new mapping rule.</div>' : \`
        <div class="col">
            <div class="row between">
                <strong>\${st.editorMode === 'add' ? 'New Mapping Row' : \`Editing Row #\${orig.table_idx}\`}</strong>
                \${st.editorMode === 'edit' ? '<button class="btn-secondary" id="btn_dup_row">Duplicate as New</button>' : ''}
            </div>
            <div class="grid-2">
                <div class="col">
                    <div class="muted"><strong>Legacy (V1)</strong></div>
                    \${fieldInput('old_namespace', 'Old Namespace', orig.old_namespace)}
                    \${fieldInput('old_class_interface', 'Old Class / Interface', orig.old_class_interface)}
                    \${fieldInput('old_member', 'Old Member', orig.old_member)}
                    \${fieldInput('old_signature', 'Old Signature', orig.old_signature)}
                </div>
                <div class="col">
                    <div class="muted"><strong>Target (V2)</strong></div>
                    \${fieldInput('new_namespace', 'New Namespace', orig.new_namespace)}
                    \${fieldInput('new_class_interface', 'New Class / Interface', orig.new_class_interface)}
                    \${fieldInput('new_member', 'New Member', orig.new_member)}
                    \${fieldInput('new_signature', 'New Signature', orig.new_signature)}
                </div>
            </div>
            <div class="\${st.editorMode === 'edit' && formValues.complexity !== (orig.complexity || '') ? 'modified' : ''}">
                <label>Complexity</label>
                <select class="row-field" data-key="complexity">
                    <option value="" \${formValues.complexity === '' ? 'selected' : ''}>(Unset)</option>
                    <option value="1:1" \${formValues.complexity === '1:1' ? 'selected' : ''}>1:1</option>
                    <option value="1:N" \${formValues.complexity === '1:N' ? 'selected' : ''}>1:N</option>
                    <option value="N:1" \${formValues.complexity === 'N:1' ? 'selected' : ''}>N:1</option>
                    <option value="M:N" \${formValues.complexity === 'M:N' ? 'selected' : ''}>M:N</option>
                    <option value="AMBIGUOUS" \${formValues.complexity === 'AMBIGUOUS' ? 'selected' : ''}>AMBIGUOUS</option>
                    <option value="DEPRECATED" \${formValues.complexity === 'DEPRECATED' ? 'selected' : ''}>DEPRECATED</option>
                </select>
            </div>
            <div class="\${st.editorMode === 'edit' && formValues.additional_notes !== (orig.additional_notes || '') ? 'modified' : ''}">
                <label>Additional Notes (Markdown)</label>
                <textarea class="row-field" data-key="additional_notes">\${esc(formValues.additional_notes || '')}</textarea>
            </div>
            <div>
                <label>Revision Note (Optional)</label>
                <input type="text" class="row-field" data-key="note" value="\${esc(formValues.note || '')}" placeholder="Why was this rule changed?" />
            </div>
            <div class="row">
                <button id="btn_save_row">Save Row</button>
                <button id="btn_save_remigrate" \${canRemigrate ? '' : 'disabled'}>Save &amp; Re-migrate Now</button>
                \${st.editorMode === 'edit' ? '<button class="btn-danger" id="btn_delete_row">Delete Row</button>' : ''}
            </div>
        </div>
    \`;

    const revHtml = !st.showRevisions ? '' : \`
        <div class="panel" style="margin-bottom:10px;">
            <div class="row between"><strong>Recent Revisions (\${esc(st.alias)})</strong></div>
            \${(st.revisions || []).map(rv => \`
                <div class="muted" style="margin-top:4px;">
                    #\${rv.id} · <strong>\${esc(rv.action)}</strong> · Row \${rv.row_id ?? 'N/A'} · \${esc(rv.note || '')}
                    \${rv.reverted_at ? '<em>(reverted)</em>' : ''}
                </div>
            \`).join('') || '<div class="muted">No revisions recorded.</div>'}
        </div>
    \`;

    document.getElementById('root').innerHTML = \`
        <div class="toolbar">
            <select id="sel_alias" style="width:auto; min-width:220px;">\${aliasOpts}</select>
            <span class="muted">\${info ? \`\${info.row_count} rows · \${revCount} undoable edit(s)\` : ''}</span>
            <button id="btn_add_row">+ Add Row</button>
            <button class="btn-secondary" id="btn_undo" \${revCount > 0 ? '' : 'disabled'}>Undo Last Edit</button>
            <button class="btn-secondary" id="btn_revs">Revisions</button>
            <button class="btn-secondary" id="btn_clone">Clone Alias...</button>
            <button class="btn-secondary" id="btn_import">Import JSON...</button>
            <button class="btn-secondary" id="btn_export">Export JSON...</button>
        </div>
        \${st.statusMessage ? \`<div class="status-banner">\${esc(st.statusMessage)}</div>\` : ''}
        \${revHtml}
        <div class="layout">
            <div class="panel">
                <div class="row" style="border-bottom:1px solid var(--vscode-widget-border); margin-bottom:8px;">
                    <button class="btn-tab \${st.activeTab === 'applied' ? 'active' : ''}" id="tab_applied">Applied Rules (Session)</button>
                    <button class="btn-tab \${st.activeTab === 'search' ? 'active' : ''}" id="tab_search">Search Mapping Table</button>
                </div>
                \${leftHtml}
            </div>
            <div class="panel">\${editorHtml}</div>
        </div>
    \`;

    document.getElementById('sel_alias').addEventListener('change', e => vscode.postMessage({ command: 'selectAlias', alias: e.target.value }));
    document.getElementById('btn_add_row').addEventListener('click', () => vscode.postMessage({ command: 'startAddRow' }));
    document.getElementById('btn_undo').addEventListener('click', () => vscode.postMessage({ command: 'undoLastEdit' }));
    document.getElementById('btn_revs').addEventListener('click', () => vscode.postMessage({ command: 'toggleRevisions' }));
    document.getElementById('btn_clone').addEventListener('click', () => vscode.postMessage({ command: 'cloneAlias' }));
    document.getElementById('btn_import').addEventListener('click', () => vscode.postMessage({ command: 'importJson' }));
    document.getElementById('btn_export').addEventListener('click', () => vscode.postMessage({ command: 'exportJson' }));
    document.getElementById('tab_applied').addEventListener('click', () => vscode.postMessage({ command: 'switchTab', tab: 'applied' }));
    document.getElementById('tab_search').addEventListener('click', () => vscode.postMessage({ command: 'switchTab', tab: 'search' }));

    const inpSearch = document.getElementById('inp_search');
    if (inpSearch) {
        inpSearch.addEventListener('input', () => {
            clearTimeout(searchDebounce);
            searchDebounce = setTimeout(() => triggerSearch(0), 300);
        });
        inpSearch.addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                clearTimeout(searchDebounce);
                triggerSearch(0);
            }
        });
        document.getElementById('sel_field').addEventListener('change', () => triggerSearch(0));
        document.getElementById('sel_comp_filter').addEventListener('change', () => triggerSearch(0));
        bindSearchResultHandlers(document.getElementById('search_results_container'));
    } else {
        document.querySelectorAll('.table-row').forEach(el => {
            el.addEventListener('click', () => vscode.postMessage({ command: 'selectRow', tableIdx: Number(el.dataset.row) }));
        });
    }

    document.querySelectorAll('.row-field').forEach(el => {
        const updateVal = () => { formValues[el.dataset.key] = el.value; };
        el.addEventListener('input', updateVal);
        el.addEventListener('change', updateVal);
    });

    const btnDup = document.getElementById('btn_dup_row');
    if (btnDup) btnDup.addEventListener('click', () => vscode.postMessage({ command: 'duplicateRow' }));

    const collectFields = () => ({
        old_namespace: formValues.old_namespace,
        old_class_interface: formValues.old_class_interface,
        old_member: formValues.old_member,
        old_signature: formValues.old_signature,
        new_namespace: formValues.new_namespace,
        new_class_interface: formValues.new_class_interface,
        new_member: formValues.new_member,
        new_signature: formValues.new_signature,
        complexity: formValues.complexity,
        additional_notes: formValues.additional_notes
    });

    const btnSave = document.getElementById('btn_save_row');
    if (btnSave) {
        btnSave.addEventListener('click', () => vscode.postMessage({
            command: 'saveRow',
            tableIdx: orig.table_idx,
            fields: collectFields(),
            note: formValues.note,
            remigrateAfter: false
        }));
    }
    const btnSaveRemig = document.getElementById('btn_save_remigrate');
    if (btnSaveRemig) {
        btnSaveRemig.addEventListener('click', () => vscode.postMessage({
            command: 'saveRow',
            tableIdx: orig.table_idx,
            fields: collectFields(),
            note: formValues.note,
            remigrateAfter: true
        }));
    }
    const btnDel = document.getElementById('btn_delete_row');
    if (btnDel) {
        btnDel.addEventListener('click', () => vscode.postMessage({
            command: 'deleteRow',
            tableIdx: orig.table_idx,
            note: formValues.note
        }));
    }

    restoreFocusSnapshot(focusSnap);
}

window.addEventListener('message', event => {
    const msg = event.data;
    if (msg.command === 'state') {
        st = msg.payload;
        syncFormFromState();
        render();
    } else if (msg.command === 'searchResults') {
        if (!st) return;
        Object.assign(st, msg.payload || {});
        renderSearchResultsContainer();
    }
});

vscode.postMessage({ command: 'ready' });
</script>
</body>
</html>`;
    }
}

module.exports = MappingEditorPanel;
