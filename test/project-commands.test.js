'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { findFirmware, isCleanBuildOutput, requestCodeModel, runProcess, suggestOutput } = require('../src/project-commands');

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-artifact-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const plan = {
        output: path.join(root, 'out'),
        board: { name: 'board', searchPath: root },
        application: { directory: path.join(root, 'app') },
        buildType: 'flash_xip',
        profile: 'debug',
    };
    await fs.mkdir(path.join(plan.output, 'output'), { recursive: true });
    await fs.writeFile(path.join(plan.output, 'CMakeCache.txt'), [
        'BOARD:UNINITIALIZED=board',
        'HPM_BUILD_TYPE:UNINITIALIZED=flash_xip',
        'CMAKE_BUILD_TYPE:STRING=debug',
        'BOARD_SEARCH_PATH:PATH=' + root,
        'CMAKE_HOME_DIRECTORY:INTERNAL=' + plan.application.directory,
    ].join('\n'));
    await fs.writeFile(path.join(plan.output, 'build.ninja'), [
        'build output/app.elf: C_EXECUTABLE_LINKER__app.2eelf_debug CMakeFiles/app.dir/main.c.obj',
        'build stale.elf: phony output/stale.elf',
        '',
    ].join('\n'));
    return plan;
}

test('finds only ELF files from the selected app, board and build mode', async t => {
    const plan = await fixture(t);
    const elf = path.join(plan.output, 'output', 'app.elf');
    await Promise.all([
        fs.writeFile(elf, 'ELF fixture'),
        fs.writeFile(path.join(plan.output, 'output', 'app.bin'), 'bin fixture'),
        fs.writeFile(path.join(plan.output, 'output', 'stale.elf'), 'previous firmware'),
    ]);
    assert.deepEqual(await findFirmware(plan), [elf]);
    await assert.rejects(findFirmware({ ...plan, buildType: 'ram' }), /构建参数/);
    await assert.rejects(findFirmware({ ...plan, board: { name: 'board' } }), /构建参数/);
    await fs.unlink(elf);
    await assert.rejects(findFirmware(plan), /ELF 固件/);
});

test('uses the current CMake code model even when stale or external ELF files exist', async t => {
    const plan = await fixture(t);
    await requestCodeModel(plan.output);
    const api = path.join(plan.output, '.cmake', 'api', 'v1');
    await fs.access(path.join(api, 'query', 'client-hpm-assistant', 'codemodel-v2'));
    const reply = path.join(api, 'reply');
    await fs.mkdir(reply);
    const write = (name, data) => fs.writeFile(path.join(reply, name), JSON.stringify(data));
    const correct = path.join(plan.output, 'custom.elf');
    await Promise.all([
        fs.writeFile(correct, 'current'),
        fs.writeFile(path.join(plan.output, 'output', 'app.elf'), 'file left by a previous build'),
        write('index-2026.json', { objects: [{ kind: 'codemodel', version: { major: 2 }, jsonFile: 'model.json' }] }),
        write('model.json', {
            paths: { source: plan.application.directory, build: plan.output },
            configurations: [{ name: 'debug', targets: [{ jsonFile: 'target.json' }] }],
        }),
        write('target.json', { type: 'EXECUTABLE', artifacts: [{ path: 'custom.elf' }, { path: '../outside.elf' }] }),
    ]);
    assert.deepEqual(await findFirmware(plan), [await fs.realpath(correct)]);
    await write('model.json', { paths: { source: plan.output, build: plan.output } });
    await assert.rejects(findFirmware(plan), /CMake File API.*目录/);
});

test('allows retry in an output containing only the extension’s File API query', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-query-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await requestCodeModel(root);
    assert.equal(await isCleanBuildOutput(root), true);
    await fs.writeFile(path.join(root, 'unrelated.log'), 'keep');
    assert.equal(await isCleanBuildOutput(root), false);
});

test('uses an out-of-SDK default for SDK samples and keeps an explicit shared output parent', () => {
    const board = { name: 'board' };
    const application = { name: 'hello_world', directory: 'sdk/samples/hello_world', custom: false };
    assert.equal(suggestOutput({ application, board, buildType: 'ram', profile: 'debug', defaultParent: 'safe' }),
        path.join('safe', 'hello_world_board_ram_debug'));
    assert.equal(suggestOutput({
        application, board, buildType: 'ram', profile: 'debug', parent: 'chosen', folder: 'custom',
    }), path.join('chosen', 'custom'));
});

test('streams process output and retains a nonzero exit code as a failure', async () => {
    let log = '';
    const options = { executable: process.execPath, args: ['-e', 'console.log("build output"); process.exitCode = 9;'] };
    await assert.rejects(runProcess(options, chunk => { log += chunk; }), /9/);
    assert.match(log, /build output/);
});
