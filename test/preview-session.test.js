'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createPreviewSession } = require('../src/preview-session');

function fixture(writeFailure) {
    const events = [];
    const session = createPreviewSession({
        prepare: async project => ({ project, previous: 'before', configured: project.contents }),
        show: async () => {
            events.push('diff');
            return async cancel => {
                events.push(cancel ? 'close' : 'release');
            };
        },
        write: async ({ configured }) => {
            if (writeFailure) throw writeFailure;
            events.push('write:' + configured);
        },
    });
    return { session, events };
}

test('opening and canceling a sidebar preview does not write', async () => {
    const { session, events } = fixture();
    const preview = await session.begin({ contents: 'after' });
    assert.deepEqual(events, ['diff']);
    await assert.rejects(session.begin({ contents: 'other' }), /当前.*预览/);
    await session.cancel(preview);
    assert.deepEqual(events, ['diff', 'close']);
    await assert.rejects(session.apply(preview), /重新预览/);
});

test('applying a preview writes the reviewed snapshot once', async () => {
    const { session, events } = fixture();
    const project = { contents: 'after' };
    const preview = await session.begin(project);
    project.contents = 'later';
    const first = session.apply(preview);
    await assert.rejects(session.apply(preview), /重新预览/);
    await first;
    assert.deepEqual(events, ['diff', 'write:after', 'release']);
});

test('an unchanged project releases the preview slot without opening a diff', async () => {
    const { session, events } = fixture();
    assert.equal(await session.begin({ contents: 'before' }), undefined);
    assert.deepEqual(events, []);
    assert.ok(await session.begin({ contents: 'after' }));
});

test('a changed file releases the preview slot after a rejected write', async () => {
    const conflict = new Error('CMakeLists.txt 已更改');
    const { session, events } = fixture(conflict);
    const preview = await session.begin({ contents: 'after' });
    await assert.rejects(session.apply(preview), conflict);
    assert.deepEqual(events, ['diff', 'release']);
    assert.ok(await session.begin({ contents: 'new preview' }));
});
