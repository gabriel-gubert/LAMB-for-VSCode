const { listAliases } = require('./registryService');

/**
 * Loads registered mapping table aliases from LAMB's SQLite registry via `lamb registry list --json`.
 */
async function loadMappingAliases(outputChannel) {
    try {
        const entries = await listAliases(outputChannel);
        return entries
            .map(entry => (typeof entry === 'string' ? entry : entry && entry.alias))
            .filter(alias => typeof alias === 'string' && alias.trim().length > 0);
    } catch (err) {
        if (outputChannel) {
            outputChannel.appendLine(`[LAMB] Warning: Failed to load mapping aliases (${err.message}).`);
        }
        return [];
    }
}

module.exports = {
    loadMappingAliases
};
