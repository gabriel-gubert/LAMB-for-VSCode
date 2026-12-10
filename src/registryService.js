const { runLambCli } = require('./cliRunner');

async function runRegistryJson(subcommandArgs, outputChannel) {
    const { stdout, cancelled } = await runLambCli(['registry', ...subcommandArgs, '--json'], outputChannel);
    if (cancelled) {
        throw new Error('Registry operation was cancelled.');
    }
    const raw = (stdout || '').trim();
    if (!raw) {
        return null;
    }
    try {
        return JSON.parse(raw);
    } catch (err) {
        throw new Error(`Invalid JSON returned by lamb registry: ${err.message}`);
    }
}

async function listAliases(outputChannel) {
    const data = await runRegistryJson(['list'], outputChannel);
    return Array.isArray(data) ? data : [];
}

async function getAliasInfo(alias, outputChannel) {
    return runRegistryJson(['info', '--alias', alias], outputChannel);
}

async function getRows(alias, rowIds, outputChannel) {
    if (!Array.isArray(rowIds) || rowIds.length === 0) {
        return [];
    }
    const idArgs = rowIds.map(id => String(id));
    const data = await runRegistryJson(['get', '--alias', alias, '--id', ...idArgs], outputChannel);
    return Array.isArray(data) ? data : [];
}

async function searchRows(alias, opts = {}, outputChannel) {
    const args = ['search', '--alias', alias];
    if (opts.query) args.push('--query', String(opts.query));
    if (opts.field) args.push('--field', String(opts.field));
    if (opts.complexity) args.push('--complexity', String(opts.complexity));
    if (opts.offset !== undefined) args.push('--offset', String(opts.offset));
    if (opts.limit !== undefined) args.push('--limit', String(opts.limit));
    return runRegistryJson(args, outputChannel);
}

async function addRow(alias, rowData, note = '', outputChannel) {
    const args = ['add', '--alias', alias, '--data', JSON.stringify(rowData)];
    if (note) args.push('--note', String(note));
    return runRegistryJson(args, outputChannel);
}

async function updateRow(alias, rowId, updates, note = '', outputChannel) {
    const args = ['update', '--alias', alias, '--id', String(rowId), '--data', JSON.stringify(updates)];
    if (note) args.push('--note', String(note));
    return runRegistryJson(args, outputChannel);
}

async function deleteRow(alias, rowId, note = '', outputChannel) {
    const args = ['delete-row', '--alias', alias, '--id', String(rowId)];
    if (note) args.push('--note', String(note));
    return runRegistryJson(args, outputChannel);
}

async function listRevisions(alias, limit = 50, outputChannel) {
    const data = await runRegistryJson(['revisions', '--alias', alias, '--limit', String(limit)], outputChannel);
    return Array.isArray(data) ? data : [];
}

async function undoLastRevision(alias, outputChannel) {
    return runRegistryJson(['undo', '--alias', alias], outputChannel);
}

async function cloneAlias(alias, newAlias, overwrite = false, outputChannel) {
    const args = ['clone', '--alias', alias, '--new-alias', newAlias];
    if (overwrite) args.push('--overwrite');
    return runRegistryJson(args, outputChannel);
}

async function importJsonFile(alias, filePath, { overwrite = false, description = '' } = {}, outputChannel) {
    const args = ['import', '--alias', alias, '--file', filePath];
    if (overwrite) args.push('--overwrite');
    if (description) args.push('--description', description);
    return runRegistryJson(args, outputChannel);
}

async function exportJsonFile(alias, outputPath, outputChannel) {
    return runRegistryJson(['export', '--alias', alias, '--output', outputPath], outputChannel);
}

module.exports = {
    listAliases,
    getAliasInfo,
    getRows,
    searchRows,
    addRow,
    updateRow,
    deleteRow,
    listRevisions,
    undoLastRevision,
    cloneAlias,
    importJsonFile,
    exportJsonFile
};
