const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

// Stub the 'vscode' module so configSync helpers can be tested outside Electron.
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
    if (request === 'vscode') {
        return 'vscode';
    }
    return origResolve.call(this, request, parent, isMain, options);
};
require.cache['vscode'] = {
    id: 'vscode',
    filename: 'vscode',
    loaded: true,
    exports: { workspace: { getConfiguration: () => ({ get: () => undefined }) } }
};

const { parsePrimitiveValue, setDeepProperty, stringifyToToml } = require('../src/configSync');

test('parsePrimitiveValue and stringifyToToml convert nested settings accurately', () => {
    assert.equal(parsePrimitiveValue('true'), true);
    assert.equal(parsePrimitiveValue('false'), false);
    assert.equal(parsePrimitiveValue('2048'), 2048);
    assert.equal(parsePrimitiveValue('zscore'), '"zscore"');

    const obj = {};
    setDeepProperty(obj, 'general.verbose', true);
    setDeepProperty(obj, 'tasks.migration.max_attempts', 3);
    const tomlText = stringifyToToml(obj);
    assert.match(tomlText, /\[general\]\s+verbose = true/);
    assert.match(tomlText, /\[tasks\.migration\]\s+max_attempts = 3/);
});

test('package.json configuration properties match settingsToToml.json 1:1', () => {
    const root = path.resolve(__dirname, '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const map = JSON.parse(fs.readFileSync(path.join(root, 'src', 'settingsToToml.json'), 'utf8'));
    const pkgKeys = Object.keys(pkg.contributes.configuration.properties)
        .filter(k => k.startsWith('lamb.'))
        .map(k => k.slice('lamb.'.length))
        .sort();
    const mapKeys = Object.keys(map).sort();
    assert.deepEqual(pkgKeys, mapKeys);
});

