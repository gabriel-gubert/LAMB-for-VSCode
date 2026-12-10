const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const MapPanelProvider = require('./mapPanelProvider');
const MigrationReviewProvider = require('./migrationReviewProvider');
const MappingEditorPanel = require('./mappingEditorPanel');
const HighlightCodeLensProvider = require('./highlightCodeLensProvider');
const MigrationSessionManager = require('./migrationSessionManager');
const { syncSettingsToToml } = require('./configSync');
const { ensureLambPythonEnv, runLambCli } = require('./cliRunner');
const { updateEditorVisualHighlights } = require('./editorHighlights');
const { loadMappingAliases } = require('./registryUtils');
const { applyDiffConfidenceGutter, clearDiffConfidenceGutter } = require('./diffGutterHighlights');
const { loadSupportedLanguages, detectEditorLanguage, buildLanguageQuickPickItems } = require('./languageUtils');
const {
    adjustHighlightsForChanges,
    filterAndReindexHighlightsForSelection,
    formatHighlightRange,
    normalizeHighlightSeverity,
    buildMigrateCliArgs
} = require('./hitlHelpers');

const outputChannel = vscode.window.createOutputChannel('LAMB Output', 'log');
const sessionManager = new MigrationSessionManager();
let activeCts = null;
let isRefreshingDiff = false;

function getHighlightSeverityQuickPick() {
    return vscode.window.showQuickPick([
        { label: '🔴 Red (Critical Severity / Highest Priority)', severity: 'critical' },
        { label: '🟡 Yellow (Warning Severity / Medium Priority)', severity: 'warning' },
        { label: '🟢 Green (Info Focus / Above-Normal Priority)', severity: 'info' },
        { label: '🧊 Blue (Don\'t Touch)', severity: 'dontTouch' }
    ], { placeHolder: 'Save Persistent Severity Highlight onto Current Selection' });
}

function parseReportFile(reportPath, selectionStartLine = 0) {
    let ruleScores = [];
    let confidence = {};
    let auditTrail = {};

    if (fs.existsSync(reportPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
            confidence = parsed.confidence || {};
            auditTrail = parsed.audit_trail || {};
            ruleScores = confidence.rule_scores || parsed.rule_scores || [];

            if (selectionStartLine > 0) {
                ruleScores = ruleScores.map(score => {
                    if (score.range) {
                        return {
                            ...score,
                            range: {
                                ...score.range,
                                start_line: score.range.start_line + selectionStartLine,
                                end_line: score.range.end_line + selectionStartLine
                            }
                        };
                    }
                    return score;
                });
            }
        } catch (err) {
            console.error('Failed to parse sidecar confidence report:', err);
        }
    }

    return { ruleScores, confidence, auditTrail };
}

async function activate(context) {
    context.subscriptions.push(outputChannel);
    context.subscriptions.push(sessionManager);
    const workspaceState = context.workspaceState;

    try {
        await ensureLambPythonEnv(context.extensionPath);
    } catch (err) {
        console.error('LAMB Python Setup Failed:', err);
    }

    syncSettingsToToml();

    const codeLensProvider = new HighlightCodeLensProvider(workspaceState);
    context.subscriptions.push(
        vscode.languages.registerCodeLensProvider({ scheme: 'file' }, codeLensProvider)
    );

    const refreshAllDecorations = () => {
        const currIter = sessionManager.currentIteration;
        const previewFsPath = sessionManager.previewFileUri ? sessionManager.previewFileUri.fsPath : null;
        const sessionCtx = {
            alias: sessionManager.alias,
            editedTableIdxs: sessionManager.sessionEditedTableIdxs,
            deletedTableIdxs: sessionManager.deletedTableIdxs
        };

        for (const editor of vscode.window.visibleTextEditors) {
            updateEditorVisualHighlights(editor, workspaceState);
            if (previewFsPath && editor.document.uri.fsPath === previewFsPath) {
                if (currIter) {
                    applyDiffConfidenceGutter(editor, currIter.ruleScores || [], sessionCtx);
                } else {
                    clearDiffConfidenceGutter(editor);
                }
            }
        }
        codeLensProvider.refresh();
    };

    const applyGutterWithRetry = () => {
        refreshAllDecorations();
        let retries = 0;
        const interval = setInterval(() => {
            retries++;
            const previewFsPath = sessionManager.previewFileUri ? sessionManager.previewFileUri.fsPath : null;
            const targetEditor = previewFsPath
                ? vscode.window.visibleTextEditors.find(e => e.document.uri.fsPath === previewFsPath)
                : null;
            if (targetEditor || retries > 10) {
                refreshAllDecorations();
                clearInterval(interval);
            }
        }, 200);
    };

    const cancelActiveRun = () => {
        if (activeCts) {
            activeCts.cancel();
        }
    };

    const runRemigrate = async (options = {}) => {
        if (!sessionManager.isActive) {
            vscode.window.showWarningMessage('No active LAMB migration session to re-migrate.');
            return;
        }
        if (sessionManager.isRunning) {
            vscode.window.showWarningMessage('A LAMB migration run is already in progress.');
            return;
        }

        let developerComments = options.comments;
        if (developerComments === undefined) {
            developerComments = await vscode.window.showInputBox({
                prompt: 'Additional Comments / Instructions for Next Iteration',
                value: sessionManager.draftComments || ''
            });
            if (developerComments === undefined) return;
        }

        const config = vscode.workspace.getConfiguration('lamb');
        const defaultThreshold = config.get('tasks.migration.summarizationThreshold', 2048);
        const currentVerbose = config.get('general.verbose', false);
        const currentLogprobs = config.get('tasks.migration.logprobs', false);

        const {
            inputCode,
            effectiveScope,
            selectionStartLine,
            liveFullCode,
            scopeDowngraded
        } = sessionManager.getCurrentInputForRemigrate();

        if (scopeDowngraded) {
            vscode.window.showInformationMessage(
                'Manual edits modified text outside the original selection bounds; re-migrating the full preview file.'
            );
        }

        const previewUriStr = sessionManager.previewFileUri.toString();
        let targetRecords = workspaceState.get(`lamb.highlights.${previewUriStr}`) || [];

        if (effectiveScope === 'selection' && sessionManager.selectionContext) {
            const prefixLines = sessionManager.selectionContext.prefix.split('\n');
            const selStartLine = prefixLines.length - 1;
            const selStartChar = prefixLines[prefixLines.length - 1].length;
            const inputLines = inputCode.split('\n');
            const selEndLine = selStartLine + inputLines.length - 1;
            const selEndChar = inputLines.length === 1
                ? selStartChar + inputLines[0].length
                : inputLines[inputLines.length - 1].length;

            targetRecords = filterAndReindexHighlightsForSelection(
                targetRecords,
                selStartLine,
                selStartChar,
                selEndLine,
                selEndChar
            );
        }

        const sidecar = sessionManager.prepareRemigrateSidecarFiles(targetRecords);
        const reportRandomId = crypto.randomBytes(4).toString('hex');
        const tempReportPath = path.join(os.tmpdir(), `lamb_report_${reportRandomId}.json`);

        const nextIterNum = (sessionManager.currentIteration ? sessionManager.currentIteration.iteration : 1) + 1;

        const cliArgs = buildMigrateCliArgs({
            alias: sessionManager.alias,
            summarizationThreshold: defaultThreshold,
            reportPath: tempReportPath,
            language: sessionManager.language,
            verbose: currentVerbose,
            logprobs: currentLogprobs,
            highlightsFilePath: sidecar.highlightsFilePath,
            userComments: developerComments,
            originalFilePath: sidecar.originalFilePath,
            previousReportPath: sidecar.previousReportPath,
            iteration: nextIterNum,
            updatedTableIdxs: sidecar.updatedTableIdxs,
            feedbackHistoryPath: sidecar.feedbackHistoryPath
        });

        outputChannel.show(true);
        sessionManager.setRunning(true);

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Running LAMB Iteration ${nextIterNum}...`,
            cancellable: true
        }, async (_progress, token) => {
            const cts = new vscode.CancellationTokenSource();
            activeCts = cts;
            const sub = token.onCancellationRequested(() => cts.cancel());

            try {
                const { stdout, cancelled } = await runLambCli(cliArgs, outputChannel, {
                    stdinData: inputCode,
                    token: cts.token
                });

                if (cts.token.isCancellationRequested || cancelled || !stdout) {
                    if (fs.existsSync(tempReportPath)) fs.unlinkSync(tempReportPath);
                    if (cancelled || cts.token.isCancellationRequested) {
                        vscode.window.showWarningMessage('LAMB Re-migration Cancelled.');
                    }
                    return;
                }

                const { ruleScores, confidence, auditTrail } = parseReportFile(tempReportPath, selectionStartLine);
                const fullCode = sessionManager.reconstructFullCode(stdout, effectiveScope, liveFullCode);

                await sessionManager.recordIteration({
                    fullCode,
                    snippetCode: stdout,
                    ruleScores,
                    confidence,
                    auditTrail,
                    reportPath: fs.existsSync(tempReportPath) ? tempReportPath : null,
                    comments: developerComments,
                    highlights: targetRecords,
                    updatedTableIdxs: sidecar.updatedTableIdxs
                });

                isRefreshingDiff = true;
                try {
                    await sessionManager.openOrRefreshDiff();
                } finally {
                    isRefreshingDiff = false;
                }
                applyGutterWithRetry();
            } catch (err) {
                if (fs.existsSync(tempReportPath)) {
                    try { fs.unlinkSync(tempReportPath); } catch (_) {}
                }
                vscode.window.showErrorMessage(`LAMB Engine Error: ${err.message}`);
            } finally {
                sub.dispose();
                cts.dispose();
                if (activeCts === cts) activeCts = null;
                sidecar.cleanup();
                sessionManager.setRunning(false);
            }
        });
    };

    const mapProvider = new MapPanelProvider(context.extensionUri, outputChannel, context);
    const reviewProvider = new MigrationReviewProvider(context.extensionUri, context, sessionManager, {
        cancelActiveRun,
        refreshDecorations: refreshAllDecorations
    });
    const mappingEditorPanel = new MappingEditorPanel(
        context.extensionUri,
        outputChannel,
        sessionManager,
        async () => runRemigrate({ comments: sessionManager.draftComments })
    );

    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider('lamb-toolsuite.mapView', mapProvider),
        vscode.window.registerWebviewViewProvider('lamb-toolsuite.reviewView', reviewProvider)
    );

    sessionManager.onDidChangeSession(() => refreshAllDecorations());

    if (vscode.window.activeTextEditor) {
        updateEditorVisualHighlights(vscode.window.activeTextEditor, workspaceState);
    }

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('lamb')) syncSettingsToToml();
        }),
        vscode.window.onDidChangeActiveTextEditor(editor => {
            if (editor) refreshAllDecorations();
        }),
        vscode.window.onDidChangeVisibleTextEditors(() => {
            refreshAllDecorations();
        }),
        vscode.workspace.onDidChangeTextDocument(async event => {
            if (sessionManager.isProgrammaticUpdate) return;
            const doc = event.document;
            if (doc.uri.scheme !== 'file') return;

            const uriStr = doc.uri.toString();
            const key = `lamb.highlights.${uriStr}`;
            const records = workspaceState.get(key);
            if (!records || records.length === 0) return;

            const updated = adjustHighlightsForChanges(records, event.contentChanges);
            await workspaceState.update(key, updated.length > 0 ? updated : undefined);

            const activeEditor = vscode.window.activeTextEditor;
            if (activeEditor && activeEditor.document.uri.toString() === uriStr) {
                updateEditorVisualHighlights(activeEditor, workspaceState);
            }
            codeLensProvider.refresh();
            reviewProvider.refresh();
        }),
        vscode.window.tabGroups.onDidChangeTabs(async () => {
            if (!sessionManager.isActive || sessionManager.isRunning || isRefreshingDiff) return;
            if (!sessionManager.isPreviewTabStillOpen()) {
                if (sessionManager.previewFileUri) {
                    await workspaceState.update(`lamb.highlights.${sessionManager.previewFileUri.toString()}`, undefined);
                }
                await sessionManager.cleanup();
            }
        })
    );

    // --- Commands ---
    context.subscriptions.push(
        vscode.commands.registerCommand('lamb-toolsuite.deleteHighlightByIndex', async (uri, targetIndex) => {
            const uriStr = uri.toString();
            const records = workspaceState.get(`lamb.highlights.${uriStr}`) || [];

            if (targetIndex >= 0 && targetIndex < records.length) {
                records.splice(targetIndex, 1);
                await workspaceState.update(`lamb.highlights.${uriStr}`, records.length > 0 ? records : undefined);
                refreshAllDecorations();
                reviewProvider.refresh();
            }
        }),

        vscode.commands.registerCommand('lamb-toolsuite.editHighlightComment', async (uri, targetIndex) => {
            const uriStr = uri.toString();
            const records = workspaceState.get(`lamb.highlights.${uriStr}`) || [];
            if (targetIndex < 0 || targetIndex >= records.length) return;

            const currentNote = records[targetIndex].comment || '';
            const newNote = await vscode.window.showInputBox({
                prompt: 'Developer Note for this LAMB Highlight (leave empty to clear)',
                value: currentNote
            });
            if (newNote === undefined) return;

            records[targetIndex] = { ...records[targetIndex], comment: newNote.trim() };
            await workspaceState.update(`lamb.highlights.${uriStr}`, records);
            refreshAllDecorations();
            reviewProvider.refresh();
        }),

        vscode.commands.registerCommand('lamb-toolsuite.addHighlight', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor || editor.selection.isEmpty) return;

            const severityChoice = await getHighlightSeverityQuickPick();
            if (!severityChoice) return;

            const commentInput = await vscode.window.showInputBox({
                prompt: 'Optional Developer Note for this Highlight (press Enter to skip)'
            });
            if (commentInput === undefined) return;

            const uriStr = editor.document.uri.toString();
            const records = workspaceState.get(`lamb.highlights.${uriStr}`) || [];
            records.push({
                startLine: editor.selection.start.line,
                startChar: editor.selection.start.character,
                endLine: editor.selection.end.line,
                endChar: editor.selection.end.character,
                severity: severityChoice.severity,
                code: editor.document.getText(editor.selection),
                comment: commentInput.trim()
            });
            await workspaceState.update(`lamb.highlights.${uriStr}`, records);
            refreshAllDecorations();
            reviewProvider.refresh();
        }),

        vscode.commands.registerCommand('lamb-toolsuite.clearHighlights', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            await workspaceState.update(`lamb.highlights.${editor.document.uri.toString()}`, undefined);
            refreshAllDecorations();
            reviewProvider.refresh();
        }),

        vscode.commands.registerCommand('lamb-toolsuite.highlightRuleSnippet', async (arg) => {
            if (!sessionManager.isActive || !arg || !arg.range) return;
            const previewUri = sessionManager.previewFileUri;
            const previewEditor = vscode.window.visibleTextEditors.find(e => e.document.uri.fsPath === previewUri.fsPath)
                || await vscode.window.showTextDocument(previewUri, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false });

            const sLine = Math.max(0, (arg.range.start_line || 1) - 1);
            const sChar = Math.max(0, (arg.range.start_column || 1) - 1);
            const eLine = Math.max(sLine, (arg.range.end_line || sLine + 1) - 1);
            const eChar = Math.max(0, arg.range.end_column !== undefined ? arg.range.end_column - 1 : previewEditor.document.lineAt(eLine).text.length);

            const selRange = new vscode.Range(new vscode.Position(sLine, sChar), new vscode.Position(eLine, eChar));
            previewEditor.selection = new vscode.Selection(selRange.start, selRange.end);
            previewEditor.revealRange(selRange, vscode.TextEditorRevealType.InCenter);

            const severityChoice = await getHighlightSeverityQuickPick();
            if (!severityChoice) return;

            const commentInput = await vscode.window.showInputBox({
                prompt: `Developer Note for Rule #${arg.ruleId || ''} Snippet`
            });
            if (commentInput === undefined) return;

            const uriStr = previewUri.toString();
            const records = workspaceState.get(`lamb.highlights.${uriStr}`) || [];
            records.push({
                startLine: selRange.start.line,
                startChar: selRange.start.character,
                endLine: selRange.end.line,
                endChar: selRange.end.character,
                severity: severityChoice.severity,
                code: previewEditor.document.getText(selRange),
                comment: commentInput.trim()
            });
            await workspaceState.update(`lamb.highlights.${uriStr}`, records);
            refreshAllDecorations();
            reviewProvider.refresh();
        }),

        vscode.commands.registerCommand('lamb-toolsuite.openMappingEditor', async (opts = {}) => {
            await mappingEditorPanel.open(opts);
        }),

        vscode.commands.registerCommand('lamb-toolsuite.openMappingRowEditor', async (arg = {}) => {
            await mappingEditorPanel.open({
                alias: arg.alias || sessionManager.alias,
                tableIdx: Number(arg.tableIdx)
            });
        }),

        vscode.commands.registerCommand('lamb-toolsuite.remigrate', async (arg) => {
            await runRemigrate(arg || {});
        }),

        vscode.commands.registerCommand('lamb-toolsuite.undoIteration', async () => {
            if (!sessionManager.isActive || !sessionManager.canUndoIteration) return;
            isRefreshingDiff = true;
            try {
                const entry = await sessionManager.undoIteration();
                if (entry) {
                    vscode.window.showInformationMessage(`Reverted preview to Iteration ${entry.iteration}.`);
                }
            } finally {
                isRefreshingDiff = false;
            }
            applyGutterWithRetry();
        }),

        vscode.commands.registerCommand('lamb-toolsuite.toggleDiffBaseline', async () => {
            if (!sessionManager.isActive) return;
            isRefreshingDiff = true;
            try {
                const base = await sessionManager.toggleDiffBaseline();
                vscode.window.showInformationMessage(
                    base === 'previous'
                        ? 'Diff left pane switched to Previous Iteration.'
                        : 'Diff left pane switched to Original Source File.'
                );
            } finally {
                isRefreshingDiff = false;
            }
            applyGutterWithRetry();
        }),

        vscode.commands.registerCommand('lamb-toolsuite.acceptMigration', async () => {
            if (!sessionManager.isActive) return;
            try {
                await sessionManager.accept(workspaceState);
                refreshAllDecorations();
                vscode.window.showInformationMessage('Accepted and applied LAMB migration changes.');
            } catch (err) {
                vscode.window.showErrorMessage(`Failed to apply changes: ${err.message}`);
            }
        }),

        vscode.commands.registerCommand('lamb-toolsuite.discardMigration', async () => {
            if (!sessionManager.isActive) return;
            const { hadMappingEdits, alias } = await sessionManager.discard(workspaceState);
            refreshAllDecorations();
            if (hadMappingEdits) {
                vscode.window.showInformationMessage(
                    `Discarded code changes (mapping table edits saved to '${alias}' remain in SQLite).`
                );
            } else {
                vscode.window.showInformationMessage('Discarded LAMB migration changes.');
            }
        }),

        vscode.commands.registerCommand('lamb-toolsuite.migrate', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showErrorMessage('No Active Source File.');
                return;
            }

            if (sessionManager.isActive && sessionManager.previewFileUri && editor.document.uri.fsPath === sessionManager.previewFileUri.fsPath) {
                await runRemigrate({});
                return;
            }

            if (sessionManager.isActive) {
                const replace = await vscode.window.showWarningMessage(
                    'A LAMB migration review session is already active. Start a new session and discard the current preview?',
                    { modal: true },
                    'Start New Session'
                );
                if (replace !== 'Start New Session') return;
                await sessionManager.discard(workspaceState);
            }

            const recognizedAliases = await loadMappingAliases(outputChannel);
            if (recognizedAliases.length === 0) {
                vscode.window.showErrorMessage(
                    'No Mapping Table(s) registered. Generate one in LAMB Toolsuite or import via: lamb registry --import <file.json> --alias <alias>'
                );
                return;
            }

            const selectedAlias = await vscode.window.showQuickPick(recognizedAliases, { placeHolder: 'Select a Mapping Table' });
            if (!selectedAlias) return;

            const config = vscode.workspace.getConfiguration('lamb');
            const defaultThreshold = config.get('tasks.migration.summarizationThreshold', 2048);
            const currentVerbose = config.get('general.verbose', false);
            const currentLogprobs = config.get('tasks.migration.logprobs', false);

            const currentSelection = editor.selection;
            const fullSourceCode = editor.document.getText();
            let sourceCodeToMigrate = fullSourceCode;
            let migrationScope = 'full_file';
            let selectionStartOffset = 0;
            let selectionEndOffset = 0;
            let selectionStartLine = 0;

            if (currentSelection && !currentSelection.isEmpty) {
                const scopeChoice = await vscode.window.showQuickPick([
                    { label: '📦 Migrate Selected Snippet Only', value: 'selection' },
                    { label: '🌐 Migrate Full File (With Multi-Highlight Awareness)', value: 'full_file' }
                ], { placeHolder: 'Migration Scope' });
                if (!scopeChoice) return;

                migrationScope = scopeChoice.value;
                if (migrationScope === 'selection') {
                    sourceCodeToMigrate = editor.document.getText(currentSelection);
                    selectionStartOffset = editor.document.offsetAt(currentSelection.start);
                    selectionEndOffset = editor.document.offsetAt(currentSelection.end);
                    selectionStartLine = currentSelection.start.line;
                }
            }

            const supportedLanguages = await loadSupportedLanguages(outputChannel);
            const detectedLanguage = await detectEditorLanguage(editor.document, supportedLanguages, outputChannel);
            const languageItems = buildLanguageQuickPickItems(detectedLanguage, supportedLanguages);
            const selectedLanguageItem = await vscode.window.showQuickPick(languageItems, {
                placeHolder: 'Select Source Code Language (or Auto-detect with LAMB)'
            });
            if (!selectedLanguageItem) return;

            const developerComments = await vscode.window.showInputBox({ prompt: 'Additional Comments/Instructions' });
            if (developerComments === undefined) return;

            const savedRecords = workspaceState.get(`lamb.highlights.${editor.document.uri.toString()}`) || [];
            let targetRecords = savedRecords;
            if (currentSelection && !currentSelection.isEmpty && migrationScope === 'selection') {
                targetRecords = filterAndReindexHighlightsForSelection(
                    savedRecords,
                    currentSelection.start.line,
                    currentSelection.start.character,
                    currentSelection.end.line,
                    currentSelection.end.character
                );
            }

            const reportRandomId = crypto.randomBytes(4).toString('hex');
            const tempReportPath = path.join(os.tmpdir(), `lamb_report_${reportRandomId}.json`);
            let highlightsFilePath = null;
            if (targetRecords.some(r => r.comment && r.comment.trim().length > 0)) {
                highlightsFilePath = path.join(os.tmpdir(), `lamb_highlights_${reportRandomId}.json`);
                const serialized = targetRecords.map(h => ({
                    severity: normalizeHighlightSeverity(h.severity),
                    range: formatHighlightRange(h),
                    comment: (h.comment || '').trim()
                }));
                fs.writeFileSync(highlightsFilePath, JSON.stringify(serialized, null, 2), 'utf8');
            }

            const cliArgs = buildMigrateCliArgs({
                alias: selectedAlias,
                summarizationThreshold: defaultThreshold,
                reportPath: tempReportPath,
                language: selectedLanguageItem.language,
                verbose: currentVerbose,
                logprobs: currentLogprobs,
                highlights: targetRecords,
                highlightsFilePath,
                userComments: developerComments
            });

            outputChannel.show(true);

            const prefix = migrationScope === 'selection' ? fullSourceCode.substring(0, selectionStartOffset) : '';
            const suffix = migrationScope === 'selection' ? fullSourceCode.substring(selectionEndOffset) : '';

            sessionManager.initializeSession({
                originalFileUri: editor.document.uri,
                originalFullCode: fullSourceCode,
                alias: selectedAlias,
                language: selectedLanguageItem.language || '',
                migrationScope,
                selectionContext: { prefix, suffix, startLine: selectionStartLine }
            });
            sessionManager.setRunning(true);

            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: 'Running LAMB Processing Suite...',
                cancellable: true
            }, async (_progress, token) => {
                const cts = new vscode.CancellationTokenSource();
                activeCts = cts;
                const sub = token.onCancellationRequested(() => cts.cancel());

                try {
                    const { stdout, cancelled } = await runLambCli(cliArgs, outputChannel, {
                        stdinData: sourceCodeToMigrate,
                        token: cts.token
                    });

                    if (cts.token.isCancellationRequested || cancelled || !stdout) {
                        if (fs.existsSync(tempReportPath)) fs.unlinkSync(tempReportPath);
                        await sessionManager.cleanup();
                        if (cancelled || cts.token.isCancellationRequested) {
                            vscode.window.showWarningMessage('LAMB Migration Task Cancelled.');
                        }
                        return;
                    }

                    const { ruleScores, confidence, auditTrail } = parseReportFile(tempReportPath, selectionStartLine);
                    const finalMigratedCode = migrationScope === 'selection' ? `${prefix}${stdout}${suffix}` : stdout;

                    await sessionManager.recordIteration({
                        fullCode: finalMigratedCode,
                        snippetCode: stdout,
                        ruleScores,
                        confidence,
                        auditTrail,
                        reportPath: fs.existsSync(tempReportPath) ? tempReportPath : null,
                        comments: developerComments,
                        highlights: targetRecords,
                        updatedTableIdxs: []
                    });

                    isRefreshingDiff = true;
                    try {
                        await sessionManager.openOrRefreshDiff();
                    } finally {
                        isRefreshingDiff = false;
                    }
                    applyGutterWithRetry();
                } catch (err) {
                    if (fs.existsSync(tempReportPath)) {
                        try { fs.unlinkSync(tempReportPath); } catch (_) {}
                    }
                    await sessionManager.cleanup();
                    vscode.window.showErrorMessage(`LAMB Engine Error: ${err.message}`);
                } finally {
                    sub.dispose();
                    cts.dispose();
                    if (activeCts === cts) activeCts = null;
                    if (highlightsFilePath && fs.existsSync(highlightsFilePath)) {
                        try { fs.unlinkSync(highlightsFilePath); } catch (_) {}
                    }
                    sessionManager.setRunning(false);
                }
            });
        })
    );
}

function deactivate() {
    sessionManager.dispose();
}

module.exports = { activate, deactivate };
