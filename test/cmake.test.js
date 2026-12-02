'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { configureCmake } = require('../src/cmake');

const base = [
    'cmake_minimum_required(VERSION 3.13)',
    'set(CMAKE_EXPORT_COMPILE_COMMANDS ON)',
    'find_package(hpm-sdk REQUIRED HINTS $ENV{HPM_SDK_BASE})',
    '',
    'project(LED001)',
    '',
    'sdk_app_src(src/main.c)',
    'sdk_src(generated/pinmux.c)',
    '',
    'generate_ide_projects()',
    '',
].join('\n');
const options = { projectName: 'LED001', localBoard: true, boardPinmux: true, sources: ['src/main.c'] };
const existing = base.replace('sdk_src(generated/pinmux.c)', 'sdk_src(../board/generated/pinmux.c)');

test('fixes LED001 Pinmux in place and preserves the existing application entry', () => {
    assert.equal(configureCmake(base, options), existing);
});

test('adds one sdk_src line for one new source and ignores headers', () => {
    const result = configureCmake(existing, {
        ...options, sources: ['src/main.c', 'src/drivers/gpio.c', 'src/gpio.h', 'src/gpio.hpp'],
    });
    assert.equal(result, existing.replace('\n\ngenerate_ide_projects()', '\nsdk_src(src/drivers/gpio.c)\n\ngenerate_ide_projects()'));
});

test('keeps handwritten registrations, includes, comments, BOM and CRLF', () => {
    const input = '\uFEFF' + existing.replace('sdk_app_src(src/main.c)', [
        'sdk_inc(my_headers)',
        'sdk_app_src(',
        '    "src/main.c" # existing source',
        '    "src/with space.c"',
        ') # keep inline',
        'if(ENABLE_DRIVER)',
        '    sdk_src(src/driver.c)',
        'endif()',
    ].join('\n')).replace(/\n/g, '\r\n');
    assert.equal(configureCmake(input, {
        ...options, sources: ['src/main.c', 'src/with space.c', 'src/driver.c'],
    }), input);
});

test('formats literal paths with spaces and preserves the inline Pinmux comment', () => {
    const input = base.replace('sdk_src(generated/pinmux.c)', 'sdk_src("generated/pinmux.c") # GPIO mapping');
    const result = configureCmake(input, { ...options, sources: ['src/main.c', 'src/with space.c'] });
    assert.ok(result.includes('sdk_src("../board/generated/pinmux.c") # GPIO mapping\nsdk_src("src/with space.c")\n'));
});

test('replaces only the old plugin block with explicit declarations', () => {
    const legacy = [
        '# BEGIN HPM ASSISTANT',
        'file(GLOB_RECURSE hpm_assistant_sources "src/*.c")',
        'sdk_app_src(${hpm_assistant_sources})',
        'sdk_inc(include)',
        '# END HPM ASSISTANT',
    ].join('\n');
    const current = base.replace('sdk_app_src(src/main.c)\nsdk_src(generated/pinmux.c)', legacy);
    assert.equal(configureCmake(current, options), existing);
});

test('detects a Pinmux registration already owned by the board CMake file', () => {
    const input = base.replace('sdk_src(generated/pinmux.c)\n', '');
    assert.equal(configureCmake(input, {
        ...options, boardCmake: 'sdk_src(generated/pinmux.c)\n',
    }), input);
});

test('preserves a real application-owned Pinmux', () => {
    assert.equal(configureCmake(base, { ...options, appPinmux: true }), base);
});

test('creates a new file with an application entry and literal source registrations', () => {
    const result = configureCmake(undefined, { ...options, sources: ['src/start.S', 'src/main.c', 'src/a.cpp'] });
    assert.match(result, /set\(BOARD board CACHE STRING/);
    assert.ok(result.includes('sdk_app_src(src/main.c)\nsdk_src(src/a.cpp)\nsdk_src(src/start.S)\nsdk_src(../board/generated/pinmux.c)'));
    assert.doesNotMatch(result, /GLOB|sdk_inc|HPM ASSISTANT/);
    assert.equal(configureCmake(result, { ...options, sources: ['src/start.S', 'src/main.c', 'src/a.cpp'] }), result);
});

test('preserves command-like text in CMake string and comment literals', () => {
    const note = 'set(NOTES [=[\nsdk_src(src/driver.c)\n# BEGIN HPM ASSISTANT\n]=])\n' +
        '#[=[\nsdk_src(src/driver.c)\n]=]\n';
    const input = existing.replace('sdk_app_src(src/main.c)', note + 'sdk_app_src(src/main.c)');
    const result = configureCmake(input, { ...options, sources: ['src/main.c', 'src/driver.c'] });
    assert.ok(result.includes(note));
    assert.ok(result.includes('sdk_src(src/driver.c)\n\ngenerate_ide_projects()'));
});

test('refuses ambiguous source expressions, incomplete markers and non-HPM projects', () => {
    const input = existing.replace('sdk_app_src(src/main.c)', 'sdk_app_src(${MY_SOURCES})');
    assert.throws(() => configureCmake(input, options), /手写|安全/);
    assert.throws(() => configureCmake(base + '\n# BEGIN HPM ASSISTANT\n', options), /标记/);
    assert.throws(() => configureCmake('project(Desktop)\n', options), /HPM SDK/);
});
