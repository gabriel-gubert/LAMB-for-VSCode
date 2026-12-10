# LAMB-for-VSCode QA/QC Guidelines

- **IPC Stream Separation:** Preserve strict `stdout` (migrated code / `--json` payloads) vs `stderr` (line-buffered, ANSI-stripped logs) separation in `src/cliRunner.js` and `src/outputLogger.js`.
- **Settings & CLI Parity:** Keep `package.json` (`contributes.configuration.properties`), `src/settingsToToml.json`, and `LAMB/src/lamb/config/schema.py` in strict 1:1 parity.
- **Vendored Wheel Sync:** Rebuild `vendor/lamb-*.whl` via `LAMB/.agents/plugins/lamb-qa-qc/skills/lamb-release-sync/scripts/sync_vendor_wheel.sh` whenever shipping `LAMB` CLI, schema, or runtime changes.
- **Verification:** Run `/home/gabriel/.lamb/venv/bin/python /home/gabriel/LAMB/.agents/plugins/lamb-qa-qc/skills/lamb-contract-audit/scripts/audit_contracts.py` after any settings, CLI, or report changes (and `node --test tests/*.test.js` when `node` is available).

