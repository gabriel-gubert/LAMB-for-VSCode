const vscode = require('vscode');

class HighlightCodeLensProvider {
    constructor(workspaceState) {
        this._workspaceState = workspaceState;
        this._onDidChangeCodeLenses = new vscode.EventEmitter();
        this.onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;
    }

    refresh() {
        this._onDidChangeCodeLenses.fire();
    }

    provideCodeLenses(document, _token) {
        const uriStr = document.uri.toString();
        const records = this._workspaceState.get(`lamb.highlights.${uriStr}`) || [];
        const codeLenses = [];

        records.forEach((highlight, index) => {
            const range = new vscode.Range(
                new vscode.Position(highlight.startLine, highlight.startChar),
                new vscode.Position(highlight.endLine, highlight.endChar)
            );

            const note = (highlight.comment || '').trim();
            const shortNote = note.length > 32 ? `${note.slice(0, 29)}...` : note;
            const noteLabel = shortNote ? `$(edit) Note: ${shortNote}` : `$(edit) Add Note`;

            codeLenses.push(
                new vscode.CodeLens(range, {
                    title: noteLabel,
                    tooltip: note || 'Attach or edit a developer comment for this LAMB highlight.',
                    command: 'lamb-toolsuite.editHighlightComment',
                    arguments: [document.uri, index]
                })
            );

            codeLenses.push(
                new vscode.CodeLens(range, {
                    title: `$(trash) Delete Highlight`,
                    tooltip: 'Delete the LAMB Highlight for this Source Code Snippet.',
                    command: 'lamb-toolsuite.deleteHighlightByIndex',
                    arguments: [document.uri, index]
                })
            );
        });

        return codeLenses;
    }
}

module.exports = HighlightCodeLensProvider;
