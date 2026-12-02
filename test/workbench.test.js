'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const manifest = require('../package.json');

const html = readFileSync(path.join(__dirname, '..', 'media', 'project.html'), 'utf8');

test('the HPM activity container exposes native workbench navigation and live watch view', () => {
    const views = manifest.contributes.views['hpm-assistant'];
    assert.deepEqual(views.map(({ id, type }) => [id, type]), [
        ['hpmAssistant.navigation', undefined],
        ['hpmAssistant.liveWatch', 'webview'],
    ]);
    assert.ok(manifest.contributes.commands.some(({ command }) => command === 'hpmAssistant.configureCmake'));
    assert.ok(manifest.contributes.commands.some(({ command }) => command === 'hpmAssistant.openLiveWatch'));
});

test('the workbench keeps independent actions and links each primary tab to a page', () => {
    const tabs = [...html.matchAll(/role="tab"[^>]*data-page="([^"]+)"/g)].map(([, id]) => id);
    assert.deepEqual(tabs, ['overview', 'project', 'tools', 'diagnostics']);
    for (const id of tabs) assert.match(html, new RegExp('id="page-' + id + '"[^>]*role="tabpanel"'));

    const overview = /id="page-overview"[\s\S]+?(?=id="page-project")/.exec(html)?.[0] ?? '';
    assert.deepEqual([...overview.matchAll(/data-action="(compile|flash|debug)"/g)].map(([, id]) => id),
        ['compile', 'flash', 'debug']);
    assert.doesNotMatch(overview, /data-action="buildFlash"/);
    assert.match(html, /data-action="previewSources"/);
    assert.match(html, /data-action="openLiveWatch"/);
    assert.match(html, /data-action="tasks"/);
});
