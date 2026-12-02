'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const features = () => require('../src/developer-features');

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'hpm-developer-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const write = async (relative, content = '') => {
        const file = path.join(root, relative);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content);
        return file;
    };
    return { root, write };
}

async function clangdFixture(t) {
    const { root, write } = await fixture(t);
    const source = path.dirname(await write('workspace/app/main.c', 'int main() { return 0; }'));
    const compiler = await write('HPM GCC/bin/riscv32-unknown-elf-gcc.exe');
    const cxx = await write('HPM GCC/bin/riscv32-unknown-elf-g++.exe');
    const output = path.join(root, 'build folder');
    const workspace = path.join(root, 'workspace');
    const database = [{ directory: output, file: path.join(source, 'main.c'), command: `"${compiler}" -c main.c` }];
    const db = await write('build folder/compile_commands.json', JSON.stringify(database));
    return { options: { workspace, source, output, compiler }, db, database, cxx, root, write };
}

test('parses GCC diagnostic locations, ANSI output, warning flags and notes', () => {
    const warning = '\u001b[1mD:\\My Projects\\LED001\\main.c:12:9:\u001b[0m warning: implicit declaration [-Wimplicit-function-declaration]';
    const text = [
        '[42/100] Building C object', warning,
        'D:/My Projects/LED001/main.c:13: fatal error: missing.h: No such file or directory',
        '../inc/config.h:3:2: note: previous declaration is here',
        'D:/SDK/bin/ld.exe: undefined reference and no location', 'ninja: build stopped: subcommand failed.', warning,
    ].join('\r\n');
    assert.deepEqual(features().parseGccDiagnostics(text), [
        { file: 'D:\\My Projects\\LED001\\main.c', line: 12, column: 9, severity: 'warning', message: 'implicit declaration', code: '-Wimplicit-function-declaration' },
        { file: 'D:/My Projects/LED001/main.c', line: 13, column: 1, severity: 'error', message: 'missing.h: No such file or directory' },
        { file: '../inc/config.h', line: 3, column: 2, severity: 'note', message: 'previous declaration is here' },
    ]);
});

test('clangd updates existing JSONC argument tokens while preserving comments, unrelated settings and .clangd', async (t) => {
    const { options, cxx, write } = await clangdFixture(t);
    const yaml = 'CompileFlags:\n  Add: [-DMY_FLAG]\n';
    const dotfile = await write('workspace/.clangd', yaml);
    const original = [
        '\ufeff{ // tooling',
        '\t// editor preferences',
        '\t"editor.fontSize": 14,',
        '\t"editor.rulers": [80, 100, ],',
        '\t"example.url": "https://localhost//path",',
        '\t"clangd.arguments": [',
        '\t\t"--background-index", // keep personal arg',
        '\t\t"--compile-commands-dir", /* db location */ "old build",',
        '\t\t"--query-driver=D:/User Toolchains/*-gcc.exe",',
        '\t],',
        '} // end', '',
    ].join('\r\n');
    const settings = await write('workspace/.vscode/settings.json', original);
    const changes = await features().planClangd(options);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].file, settings);
    assert.equal(changes[0].before, original);
    assert.match(changes[0].after, /^\ufeff\{ \/\/ tooling\r\n\t\/\/ editor preferences\r\n/);
    assert.ok(changes[0].after.includes('"--background-index", // keep personal arg'));
    assert.ok(changes[0].after.includes('/* db location */'));
    assert.ok(changes[0].after.includes('"example.url": "https://localhost//path"'));
    assert.ok(changes[0].after.includes(`--compile-commands-dir=${options.output.replaceAll('\\', '/')}`));
    assert.ok(changes[0].after.includes(['D:/User Toolchains/*-gcc.exe', options.compiler, cxx].map(file => file.replaceAll('\\', '/')).join(',')));
    assert.ok(!changes[0].after.includes('old build'));
    assert.equal(await fs.readFile(settings, 'utf8'), original);
    assert.equal(await fs.readFile(dotfile, 'utf8'), yaml);
    await fs.writeFile(settings, changes[0].after);
    assert.deepEqual(await features().planClangd(options), []);
});

test('clangd guards the build database and prepares a new workspace settings file', async (t) => {
    const { options, db, database } = await clangdFixture(t);
    const [change] = await features().planClangd(options);
    assert.equal(change.before, undefined);
    const settings = JSON.parse(change.after);
    assert.deepEqual(settings['clangd.arguments'].map(arg => arg.split('=')[0]), ['--compile-commands-dir', '--query-driver']);
    await fs.writeFile(db, JSON.stringify([{ ...database[0], command: `ccache ${database[0].command}` }]));
    assert.equal((await features().planClangd(options)).length, 1);
    await fs.writeFile(db, JSON.stringify([{ ...database[0], arguments: ['sccache', options.compiler, '-c', 'main.c'] }]));
    assert.equal((await features().planClangd(options)).length, 1);
    await fs.writeFile(db, JSON.stringify([{ ...database[0], file: path.join(options.workspace, 'other', 'main.c') }]));
    await assert.rejects(features().planClangd(options), /compile_commands\.json/);
    await fs.writeFile(db, JSON.stringify([{ ...database[0], command: 'unknown-gcc -c main.c' }]));
    await assert.rejects(features().planClangd(options), /compile_commands\.json/);
    await fs.unlink(db);
    await assert.rejects(features().planClangd(options), /compile_commands\.json/);
});

test('clangd preserves surrounding settings when adding the argument array and rejects bad JSONC', async (t) => {
    const { options, write } = await clangdFixture(t);
    const file = await write('workspace/.vscode/settings.json', '{\n  // external preference\n  "ext.value": {"one": 1,},\n}\n');
    const [change] = await features().planClangd(options);
    assert.ok(change.after.includes('  // external preference\n  "ext.value": {"one": 1,},'));
    await fs.writeFile(file, change.after);
    assert.deepEqual(await features().planClangd(options), []);
    await fs.writeFile(file, '{ "clangd.arguments": [], "clangd.arguments": [] }');
    await assert.rejects(features().planClangd(options), /clangd\.arguments/);
    await fs.writeFile(file, '{ "clangd.arguments": ["--query-driver"] }');
    await assert.rejects(features().planClangd(options), /--query-driver/);
});

test('history persists independent records and prepares a checked inverse edit for adds and deletions', async (t) => {
    const { root, write } = await fixture(t);
    const added = await write('workspace/.vscode/settings.json', 'created');
    const changed = await write('workspace/CMakeLists.txt', 'configured');
    const removed = path.join(root, 'workspace', 'removed.txt');
    const workspace = path.join(root, 'workspace');
    const storage = path.join(root, 'storage');
    const first = features().createChangeHistory(storage);
    const second = features().createChangeHistory(storage);
    const [record, other] = await Promise.all([
        first.record(workspace, '配置工程', [{ file: changed, before: 'original', after: 'configured' },
            { file: removed, before: '', after: undefined }, { file: added, before: undefined, after: 'created' }]),
        second.record(workspace, '独立操作', [{ file: changed, before: 'oldest', after: 'configured' }]),
    ]);
    const list = await features().createChangeHistory(storage).list(workspace);
    assert.deepEqual(new Set(list.map(item => item.id)), new Set([record.id, other.id]));
    assert.deepEqual(record.files, [{ file: changed, action: 'modify' }, { file: removed, action: 'delete' }, { file: added, action: 'add' }]);
    assert.deepEqual(await second.restore(workspace, record.id), [
        { file: changed, before: 'configured', after: 'original' },
        { file: removed, before: undefined, after: '' },
        { file: added, before: 'created', after: undefined },
    ]);
    assert.equal(await fs.readFile(changed, 'utf8'), 'configured');
    await fs.writeFile(changed, 'manual change');
    await assert.rejects(second.restore(workspace, record.id), /修改|变化/);
});

test('workspace file boundaries reject traversal and a symbolic path to another directory', async (t) => {
    const { root, write } = await fixture(t);
    await write('workspace/.gitignore');
    const external = await write('other/file.txt', 'outside');
    const workspace = path.join(root, 'workspace');
    await fs.symlink(path.dirname(external), path.join(workspace, 'redirect'), 'junction');
    const history = features().createChangeHistory(path.join(root, 'history'));
    const change = { before: 'old', after: 'outside' };
    await assert.rejects(history.record(workspace, 'outside', [{ ...change, file: external }]), /工作区/);
    await assert.rejects(history.record(workspace, 'redirect', [{ ...change, file: 'redirect/file.txt' }]), /链接|工作区/);
    assert.deepEqual(await history.list(workspace), []);
});
