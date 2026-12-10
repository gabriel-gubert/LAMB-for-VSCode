const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const {
    extractSelectionSlice,
    formatHighlightRange,
    normalizeHighlightSeverity
} = require('./hitlHelpers');

function safeUnlink(filePath) {
    if (!filePath) return;
    try {
        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
        }
    } catch (err) {
        console.error('Failed to remove temp file:', filePath, err);
    }
}

class MigrationSessionManager {
    constructor() {
        this._onDidChangeSession = new vscode.EventEmitter();
        this.onDidChangeSession = this._onDidChangeSession.event;
        this._resetState();
    }

    _resetState() {
        this.sessionId = null;
        this.originalFileUri = null;
        this.originalFullCode = '';
        this.alias = '';
        this.language = '';
        this.migrationScope = 'full_file';
        this.selectionContext = { prefix: '', suffix: '', startLine: 0 };

        this.previewFilePath = null;
        this.previewFileUri = null;
        this.originalTempPath = null;
        this.previousDiffTempPath = null;
        this.reportPaths = [];

        this.iterations = [];
        this.currentIndex = -1;
        this.diffBaseline = 'original';

        this.pendingUpdatedTableIdxs = new Set();
        this.sessionEditedTableIdxs = new Set();
        this.deletedTableIdxs = new Set();
        this.draftComments = '';
        this.isRunning = false;
        this.isProgrammaticUpdate = false;
    }

    get isActive() {
        return Boolean(this.sessionId && this.originalFileUri && this.previewFileUri);
    }

    get currentIteration() {
        if (this.currentIndex >= 0 && this.currentIndex < this.iterations.length) {
            return this.iterations[this.currentIndex];
        }
        return null;
    }

    get canUndoIteration() {
        return this.currentIndex > 0;
    }

    get hasMultipleIterations() {
        return this.iterations.length > 1;
    }

    get hasUnsavedMappingEdits() {
        return this.sessionEditedTableIdxs.size > 0 || this.deletedTableIdxs.size > 0;
    }

    async _syncContextKeys() {
        await vscode.commands.executeCommand('setContext', 'lambMigrationActive', this.isActive);
        await vscode.commands.executeCommand('setContext', 'lambCanUndoIteration', this.isActive && this.canUndoIteration);
        await vscode.commands.executeCommand('setContext', 'lambHasMultipleIterations', this.isActive && this.hasMultipleIterations);
    }

    _emitChange() {
        this._onDidChangeSession.fire(this);
    }

    setRunning(running) {
        this.isRunning = Boolean(running);
        this._emitChange();
    }

    setDraftComments(comments) {
        this.draftComments = String(comments || '');
    }

    initializeSession({
        originalFileUri,
        originalFullCode,
        alias,
        language,
        migrationScope = 'full_file',
        selectionContext = { prefix: '', suffix: '', startLine: 0 }
    }) {
        this._cleanupFiles();
        this._resetState();

        const randId = crypto.randomBytes(4).toString('hex');
        const ext = path.extname(originalFileUri.fsPath);

        this.sessionId = randId;
        this.originalFileUri = originalFileUri;
        this.originalFullCode = originalFullCode;
        this.alias = alias;
        this.language = language || '';
        this.migrationScope = migrationScope;
        this.selectionContext = {
            prefix: selectionContext.prefix || '',
            suffix: selectionContext.suffix || '',
            startLine: Number(selectionContext.startLine || 0)
        };

        this.previewFilePath = path.join(os.tmpdir(), `lamb_migration_${randId}${ext}`);
        this.previewFileUri = vscode.Uri.file(this.previewFilePath);
        this.originalTempPath = path.join(os.tmpdir(), `lamb_orig_${randId}${ext}`);
        this.previousDiffTempPath = path.join(os.tmpdir(), `lamb_prev_${randId}${ext}`);

        const initialSlice =
            this.migrationScope === 'selection'
                ? extractSelectionSlice(originalFullCode, this.selectionContext.prefix, this.selectionContext.suffix).slice
                : originalFullCode;
        fs.writeFileSync(this.originalTempPath, initialSlice, 'utf8');
        fs.writeFileSync(this.previousDiffTempPath, originalFullCode, 'utf8');
    }

    async _writePreviewContent(fullCode) {
        const previewDoc = vscode.workspace.textDocuments.find(
            doc => this.previewFileUri && doc.uri.fsPath === this.previewFileUri.fsPath
        );

        this.isProgrammaticUpdate = true;
        try {
            if (previewDoc) {
                const edit = new vscode.WorkspaceEdit();
                const lastLine = Math.max(0, previewDoc.lineCount - 1);
                const fullRange = new vscode.Range(
                    new vscode.Position(0, 0),
                    previewDoc.lineAt(lastLine).range.end
                );
                edit.replace(previewDoc.uri, fullRange, fullCode);
                await vscode.workspace.applyEdit(edit);
                await previewDoc.save();
            } else {
                fs.writeFileSync(this.previewFilePath, fullCode, 'utf8');
            }
        } finally {
            this.isProgrammaticUpdate = false;
        }
    }

    _syncPreviousDiffBaseline() {
        if (!this.previousDiffTempPath) return;
        if (this.currentIndex > 0 && this.iterations[this.currentIndex - 1]) {
            fs.writeFileSync(this.previousDiffTempPath, this.iterations[this.currentIndex - 1].fullCode, 'utf8');
        } else {
            fs.writeFileSync(this.previousDiffTempPath, this.originalFullCode, 'utf8');
        }
    }

    async recordIteration({
        fullCode,
        snippetCode,
        ruleScores = [],
        confidence = {},
        auditTrail = {},
        reportPath = null,
        comments = '',
        highlights = [],
        updatedTableIdxs = []
    }) {
        if (this.currentIndex >= 0 && this.currentIndex < this.iterations.length - 1) {
            this.iterations = this.iterations.slice(0, this.currentIndex + 1);
        }

        const nextIterNum = this.iterations.length > 0
            ? this.iterations[this.iterations.length - 1].iteration + 1
            : 1;

        if (reportPath) {
            this.reportPaths.push(reportPath);
        }

        if (!this.language && auditTrail && auditTrail.language) {
            this.language = auditTrail.language;
        }

        const entry = {
            iteration: nextIterNum,
            fullCode,
            snippetCode,
            ruleScores,
            confidence,
            auditTrail,
            reportPath,
            comments: String(comments || ''),
            highlights: Array.isArray(highlights) ? highlights.map(h => ({ ...h })) : [],
            updatedTableIdxs: [...updatedTableIdxs]
        };

        this.iterations.push(entry);
        this.currentIndex = this.iterations.length - 1;
        this.pendingUpdatedTableIdxs.clear();
        this.draftComments = '';

        await this._writePreviewContent(fullCode);
        this._syncPreviousDiffBaseline();
        await this._syncContextKeys();
        this._emitChange();
        return entry;
    }

    async switchToIteration(index) {
        if (index < 0 || index >= this.iterations.length) {
            return null;
        }
        this.currentIndex = index;
        const entry = this.iterations[index];
        await this._writePreviewContent(entry.fullCode);
        this._syncPreviousDiffBaseline();
        await this._syncContextKeys();
        if (this.diffBaseline === 'previous' && this.currentIndex === 0) {
            this.diffBaseline = 'original';
        }
        await this.openOrRefreshDiff();
        this._emitChange();
        return entry;
    }

    async undoIteration() {
        if (!this.canUndoIteration) {
            return null;
        }
        return this.switchToIteration(this.currentIndex - 1);
    }

    async toggleDiffBaseline() {
        if (!this.hasMultipleIterations && this.diffBaseline === 'original') {
            return this.diffBaseline;
        }
        if (this.diffBaseline === 'original' && this.currentIndex > 0) {
            this.diffBaseline = 'previous';
        } else {
            this.diffBaseline = 'original';
        }
        this._syncPreviousDiffBaseline();
        await this.openOrRefreshDiff();
        this._emitChange();
        return this.diffBaseline;
    }

    async openOrRefreshDiff() {
        if (!this.isActive) return;

        const usePrevious = this.diffBaseline === 'previous' && this.currentIndex > 0 && fs.existsSync(this.previousDiffTempPath);
        const leftUri = usePrevious ? vscode.Uri.file(this.previousDiffTempPath) : this.originalFileUri;
        const iterLabel = this.currentIteration ? `Iter ${this.currentIteration.iteration}` : 'LAMB';
        const baseLabel = usePrevious ? `Iter ${this.iterations[this.currentIndex - 1].iteration}` : path.basename(this.originalFileUri.fsPath);
        const title = `${baseLabel} ↔ Migrated Preview (${iterLabel} · LAMB)`;

        await vscode.commands.executeCommand('vscode.diff', leftUri, this.previewFileUri, title);
    }

    getLivePreviewCode() {
        if (!this.previewFilePath) return '';
        const previewDoc = vscode.workspace.textDocuments.find(
            doc => this.previewFileUri && doc.uri.fsPath === this.previewFileUri.fsPath
        );
        if (previewDoc) {
            return previewDoc.getText();
        }
        if (fs.existsSync(this.previewFilePath)) {
            return fs.readFileSync(this.previewFilePath, 'utf8');
        }
        return this.currentIteration ? this.currentIteration.fullCode : '';
    }

    getCurrentInputForRemigrate() {
        const liveFull = this.getLivePreviewCode();
        if (this.migrationScope === 'selection') {
            const extracted = extractSelectionSlice(liveFull, this.selectionContext.prefix, this.selectionContext.suffix);
            if (extracted.ok) {
                return {
                    inputCode: extracted.slice,
                    effectiveScope: 'selection',
                    selectionStartLine: this.selectionContext.startLine,
                    liveFullCode: liveFull
                };
            }
            return {
                inputCode: liveFull,
                effectiveScope: 'full_file',
                selectionStartLine: 0,
                liveFullCode: liveFull,
                scopeDowngraded: true
            };
        }

        return {
            inputCode: liveFull,
            effectiveScope: 'full_file',
            selectionStartLine: 0,
            liveFullCode: liveFull
        };
    }

    reconstructFullCode(migratedOutput, effectiveScope, liveFullCode) {
        if (effectiveScope === 'selection') {
            return `${this.selectionContext.prefix}${migratedOutput}${this.selectionContext.suffix}`;
        }
        return migratedOutput;
    }

    prepareRemigrateSidecarFiles(highlights = []) {
        const tempCreated = [];
        const randId = crypto.randomBytes(4).toString('hex');

        let highlightsFilePath = null;
        if (Array.isArray(highlights) && highlights.length > 0) {
            highlightsFilePath = path.join(os.tmpdir(), `lamb_highlights_${randId}.json`);
            const serialized = highlights.map(h => ({
                severity: normalizeHighlightSeverity(h.severity),
                range: formatHighlightRange(h),
                comment: (h.comment || '').trim()
            }));
            fs.writeFileSync(highlightsFilePath, JSON.stringify(serialized, null, 2), 'utf8');
            tempCreated.push(highlightsFilePath);
        }

        let previousReportPath = null;
        const curr = this.currentIteration;
        if (curr) {
            if (curr.reportPath && fs.existsSync(curr.reportPath)) {
                previousReportPath = curr.reportPath;
            } else {
                previousReportPath = path.join(os.tmpdir(), `lamb_prev_report_${randId}.json`);
                fs.writeFileSync(
                    previousReportPath,
                    JSON.stringify({ confidence: curr.confidence, audit_trail: curr.auditTrail }, null, 2),
                    'utf8'
                );
                tempCreated.push(previousReportPath);
            }
        }

        let feedbackHistoryPath = null;
        if (this.iterations.length > 0) {
            feedbackHistoryPath = path.join(os.tmpdir(), `lamb_fb_${randId}.json`);
            const fbPayload = this.iterations.map(it => ({
                iteration: it.iteration,
                comments: it.comments,
                highlights: it.highlights.map(h => ({
                    severity: normalizeHighlightSeverity(h.severity),
                    range: formatHighlightRange(h),
                    comment: h.comment || ''
                })),
                updated_table_idxs: it.updatedTableIdxs
            }));
            fs.writeFileSync(feedbackHistoryPath, JSON.stringify(fbPayload, null, 2), 'utf8');
            tempCreated.push(feedbackHistoryPath);
        }

        return {
            originalFilePath: this.originalTempPath && fs.existsSync(this.originalTempPath) ? this.originalTempPath : null,
            previousReportPath,
            highlightsFilePath,
            feedbackHistoryPath,
            updatedTableIdxs: Array.from(this.pendingUpdatedTableIdxs).sort((a, b) => a - b),
            cleanup: () => tempCreated.forEach(safeUnlink)
        };
    }

    onMappingRowUpdated(rowId) {
        const id = Number(rowId);
        if (!Number.isInteger(id)) return;
        this.pendingUpdatedTableIdxs.add(id);
        this.sessionEditedTableIdxs.add(id);
        this.deletedTableIdxs.delete(id);
        this._emitChange();
    }

    onMappingRowAdded(rowId) {
        const id = Number(rowId);
        if (!Number.isInteger(id)) return;
        this.pendingUpdatedTableIdxs.add(id);
        this.sessionEditedTableIdxs.add(id);
        this.deletedTableIdxs.delete(id);
        this._emitChange();
    }

    onMappingRowDeleted(rowId) {
        const id = Number(rowId);
        if (!Number.isInteger(id)) return;
        this.pendingUpdatedTableIdxs.delete(id);
        this.deletedTableIdxs.add(id);
        this._emitChange();
    }

    onMappingUndo(undoResult) {
        if (!undoResult || undoResult.row_id === undefined) return;
        const id = Number(undoResult.row_id);
        if (undoResult.reverted_action === 'INSERT') {
            this.pendingUpdatedTableIdxs.delete(id);
            this.sessionEditedTableIdxs.delete(id);
        } else {
            this.pendingUpdatedTableIdxs.add(id);
            this.sessionEditedTableIdxs.add(id);
            this.deletedTableIdxs.delete(id);
        }
        this._emitChange();
    }

    async _closePreviewTabs() {
        if (!this.previewFileUri) return;
        const targetFsPath = this.previewFileUri.fsPath;
        for (const group of vscode.window.tabGroups.all) {
            for (const tab of group.tabs) {
                const input = tab.input;
                const matchesModified = input && input.modified && input.modified.fsPath === targetFsPath;
                const matchesSingle = input && input.uri && input.uri.fsPath === targetFsPath;
                if (matchesModified || matchesSingle) {
                    try {
                        await vscode.window.tabGroups.close(tab, true);
                    } catch (err) {
                        console.error('Failed closing diff tab:', err);
                    }
                }
            }
        }
    }

    isPreviewTabStillOpen() {
        if (!this.previewFileUri) return false;
        const targetFsPath = this.previewFileUri.fsPath;
        for (const group of vscode.window.tabGroups.all) {
            for (const tab of group.tabs) {
                const input = tab.input;
                if (
                    (input && input.modified && input.modified.fsPath === targetFsPath) ||
                    (input && input.uri && input.uri.fsPath === targetFsPath)
                ) {
                    return true;
                }
            }
        }
        return false;
    }

    async accept(workspaceState) {
        if (!this.isActive) return;
        const finalCode = this.getLivePreviewCode();
        const origUri = this.originalFileUri;

        const openDoc = vscode.workspace.textDocuments.find(d => d.uri.fsPath === origUri.fsPath);
        if (openDoc) {
            const edit = new vscode.WorkspaceEdit();
            const lastLine = Math.max(0, openDoc.lineCount - 1);
            const fullRange = new vscode.Range(new vscode.Position(0, 0), openDoc.lineAt(lastLine).range.end);
            edit.replace(origUri, fullRange, finalCode);
            await vscode.workspace.applyEdit(edit);
            await openDoc.save();
        } else {
            fs.writeFileSync(origUri.fsPath, finalCode, 'utf8');
        }

        if (workspaceState) {
            await workspaceState.update(`lamb.highlights.${origUri.toString()}`, undefined);
            if (this.previewFileUri) {
                await workspaceState.update(`lamb.highlights.${this.previewFileUri.toString()}`, undefined);
            }
        }

        await this._closePreviewTabs();
        await this.cleanup();
    }

    async discard(workspaceState) {
        if (!this.isActive) return { hadMappingEdits: false, alias: this.alias };
        const hadMappingEdits = this.hasUnsavedMappingEdits;
        const alias = this.alias;

        if (workspaceState && this.previewFileUri) {
            await workspaceState.update(`lamb.highlights.${this.previewFileUri.toString()}`, undefined);
        }

        await this._closePreviewTabs();
        await this.cleanup();
        return { hadMappingEdits, alias };
    }

    _cleanupFiles() {
        safeUnlink(this.previewFilePath);
        safeUnlink(this.originalTempPath);
        safeUnlink(this.previousDiffTempPath);
        for (const p of this.reportPaths || []) {
            safeUnlink(p);
        }
    }

    async cleanup() {
        this._cleanupFiles();
        this._resetState();
        await this._syncContextKeys();
        this._emitChange();
    }

    dispose() {
        this._cleanupFiles();
        this._resetState();
        this._onDidChangeSession.dispose();
    }
}

module.exports = MigrationSessionManager;
