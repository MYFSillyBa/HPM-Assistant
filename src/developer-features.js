'use strict';

// Adapted from auto-CMake's DevelopmentConfiguration, BuildDiagnostics and ChangeHistory.
// Copyright (c) 2026 CMakeDapLink contributors. MIT License.
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const windows = process.platform === 'win32';
const asCmakePath = value => windows ? value.replaceAll('\\', '/') : value;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const argumentSetting = 'clangd.arguments';
const databaseFlag = '--compile-commands-dir';
const driverFlag = '--query-driver';

function parseGccDiagnostics(text) {
    const diagnostics = [];
    const seen = new Set();
    const output = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
    for (const entry of output.split(/\r\n|\n|\r/)) {
        const match = /^(.+?):(\d+)(?::(\d+))?:\s*(fatal error|error|warning|note):\s*(.+)$/i.exec(entry.trim());
        if (!match) continue;
        const [, file, rawLine, rawColumn, kind, detail] = match;
        const line = Number(rawLine);
        const column = Math.max(1, Number(rawColumn ?? 1));
        if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column)) continue;
        const flag = /\s+\[(-W[^\]\s]+)\]$/.exec(detail);
        const severity = kind.toLowerCase().endsWith('error') ? 'error' : kind.toLowerCase();
        const message = flag ? detail.slice(0, flag.index).trimEnd() : detail;
        const item = { file, line, column, severity, message };
        if (flag) item.code = flag[1];
        const key = JSON.stringify(item);
        if (seen.has(key)) continue;
        seen.add(key);
        diagnostics.push(item);
    }
    return diagnostics;
}

function relativeFile(root, file) {
    const relative = path.relative(root, file);
    return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
        ? relative : undefined;
}

async function openWorkspace(workspace) {
    if (!workspace) throw new Error('请选择本地工作区。');
    const requested = path.resolve(workspace);
    const root = await fs.realpath(requested);
    if (!(await fs.stat(root)).isDirectory()) throw new Error('请选择工作区目录。');
    return { root, requested, key: windows ? root.toLowerCase() : root };
}

async function workspaceFile(workspace, filename) {
    if (typeof filename !== 'string' || !filename || filename.includes('\0')) throw new Error('工作区文件路径无效。');
    const target = path.resolve(workspace.requested, filename);
    const relative = relativeFile(workspace.requested, target) ?? relativeFile(workspace.root, target);
    if (!relative || (windows && relative.includes(':'))) throw new Error(`文件必须位于当前工作区内（${filename}）。`);
    const parts = relative.split(path.sep);
    let current = workspace.root;
    for (const [index, part] of parts.entries()) {
        current = path.join(current, part);
        let entry;
        try {
            entry = await fs.lstat(current);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            break;
        }
        if (entry.isSymbolicLink()) throw new Error(`工作区文件路径经过链接（${current}）。`);
        if (index === parts.length - 1 ? !entry.isFile() : !entry.isDirectory()) {
            throw new Error(`工作区文件路径无效（${current}）。`);
        }
    }
    return { relative, file: path.join(workspace.root, relative) };
}

async function readText(file) {
    let bytes;
    try {
        bytes = await fs.readFile(file);
    } catch (error) {
        if (error.code === 'ENOENT') return undefined;
        throw error;
    }
    try {
        return decoder.decode(bytes);
    } catch (error) {
        throw new Error(`文件需要使用 UTF-8 编码（${file}）。`, { cause: error });
    }
}

function scanSettings(text) {
    // Track JSONC token offsets so the original comments and formatting remain editable in place.
    const pattern = /"(?:\\[^\r\n]|[^"\\\r\n])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[{}\[\]:,]/g;
    const syntax = [];
    const edits = [];
    for (const match of text.matchAll(pattern)) {
        const value = match[0];
        const token = { value, start: match.index, end: match.index + value.length };
        if (value.startsWith('/')) edits.push({ ...token, value: ' ' });
        else syntax.push(token);
    }
    for (const [index, token] of syntax.entries()) {
        const next = syntax[index + 1];
        if (token.value === ',' && (next?.value === ']' || next?.value === '}') &&
            /^(?:\s|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*$/.test(text.slice(token.end, next.start))) {
            edits.push({ ...token, value: ' ' });
        }
    }
    let object;
    try {
        object = JSON.parse(applyEdits(text, edits).replace(/^\ufeff/, ''));
    } catch (error) {
        throw new Error('工作区 settings.json 的 JSONC 格式无效。', { cause: error });
    }
    if (!object || typeof object !== 'object' || Array.isArray(object)) throw new Error('工作区 settings.json 必须是 JSON 对象。');
    let depth = 0;
    const keys = [];
    for (const [index, token] of syntax.entries()) {
        if (token.value === '{' || token.value === '[') depth++;
        if (token.value === '}' || token.value === ']') depth--;
        if (depth === 1 && token.value.startsWith('"') && syntax[index + 1]?.value === ':') {
            keys.push({ name: JSON.parse(token.value), index });
        }
    }
    return { object, syntax, keys };
}

function applyEdits(text, edits) {
    for (const { start, end, value } of edits.sort((left, right) => right.start - left.start)) {
        text = text.slice(0, start) + value + text.slice(end);
    }
    return text;
}

function mergeArguments(input, directory, queryDrivers) {
    const values = input.slice();
    const additions = [];
    const drivers = [];
    let databaseIndex = -1;
    let driverIndex = -1;
    for (let index = 0; index < input.length; index++) {
        const [flag, assigned] = /^([^=]+)(?:=(.*))?$/.exec(input[index])?.slice(1) ?? [];
        if (flag !== databaseFlag && flag !== driverFlag) continue;
        const valueIndex = index;
        const parameter = assigned ?? input[index + 1];
        if (!parameter || (assigned === undefined && parameter.startsWith('-'))) throw new Error(`现有 clangd 参数缺少值（${flag}）。`);
        if (assigned === undefined) values[++index] = undefined;
        values[valueIndex] = undefined;
        if (flag === databaseFlag) {
            if (databaseIndex < 0) databaseIndex = valueIndex;
        } else {
            if (driverIndex < 0) driverIndex = valueIndex;
            drivers.push(...parameter.split(',').filter(Boolean));
        }
    }
    const merged = new Map();
    for (const driver of [...drivers, ...queryDrivers]) {
        const key = windows ? driver.replaceAll('\\', '/').toLowerCase() : driver;
        if (!merged.has(key)) merged.set(key, driver);
    }
    const desiredDriverFlag = `${driverFlag}=${[...merged.values()].join(',')}`;
    const desiredDatabaseFlag = `${databaseFlag}=${directory}`;
    if (databaseIndex < 0) additions.push(desiredDatabaseFlag);
    else values[databaseIndex] = desiredDatabaseFlag;
    if (driverIndex < 0) additions.push(desiredDriverFlag);
    else values[driverIndex] = desiredDriverFlag;
    return { values, additions };
}

function editClangdArguments(before, output, drivers) {
    const text = before ?? '{}\n';
    const { object, syntax, keys } = scanSettings(text);
    const declarations = keys.filter(item => item.name === argumentSetting);
    if (declarations.length > 1) throw new Error(`工作区 settings.json 含有重复的 ${argumentSetting}。`);
    const current = declarations.length ? object[argumentSetting] : [];
    if (!Array.isArray(current) || !current.every(value => typeof value === 'string')) {
        throw new Error(`${argumentSetting} 必须是字符串数组。`);
    }
    const { values, additions } = mergeArguments(current, asCmakePath(output), drivers.map(asCmakePath));
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const indent = /^\s*(\t| {1,8})"/m.exec(text)?.[1] ?? '    ';
    if (!declarations.length) {
        const opening = syntax[0].end;
        const contents = additions.map(value => indent + indent + JSON.stringify(value)).join(',' + eol);
        const member = `${eol}${indent}"${argumentSetting}": [${eol}${contents}${eol}${indent}]${keys.length ? ',' : ''}`;
        const rest = text.slice(opening);
        return text.slice(0, opening) + member + (/^\s*[\r\n]/.test(rest) ? '' : eol) + rest;
    }

    const opening = declarations[0].index + 2;
    const edits = [];
    const rendered = additions.map(value => `${indent}${indent}${JSON.stringify(value)}`).join(',' + eol);
    if (additions.length) {
        const offset = syntax[opening].end;
        edits.push({ start: offset, end: offset, value: eol + rendered + (current.length ? ',' : '') + eol });
    }
    let index = 0;
    for (let cursor = opening + 1; syntax[cursor].value !== ']'; cursor++) {
        const token = syntax[cursor];
        if (token.value === ',') continue;
        const position = index++;
        if (values[position] === current[position]) continue;
        edits.push({ ...token, value: values[position] === undefined ? '' : JSON.stringify(values[position]) });
        if (values[position] === undefined && syntax[cursor + 1].value === ',') {
            edits.push({ ...syntax[cursor + 1], value: '' });
        }
    }
    return applyEdits(text, edits);
}

function compileDriver(entry) {
    let args = entry.arguments;
    if (!Array.isArray(args)) {
        if (typeof entry.command !== 'string') return undefined;
        const tokens = entry.command.matchAll(/"([^"]+)"|'([^']+)'|(\S+)/g);
        args = [tokens.next().value, tokens.next().value].map(token => token?.slice(1).find(Boolean));
    }
    const first = args[0];
    const wrapped = typeof first === 'string' && /(?:^|[/\\])(?:ccache|sccache)(?:\.exe)?$/i.test(first);
    return wrapped ? args[1] : first;
}

async function planClangd({ workspace, source, output, compiler }) {
    const directory = await openWorkspace(workspace);
    if (!source || !output || !compiler) throw new Error('请先选择 HPM 应用、构建目录以及编译器。');
    source = await fs.realpath(source);
    if (path.relative(directory.root, source) && !relativeFile(directory.root, source)) {
        throw new Error('所选 HPM 应用必须位于要配置 clangd 的工作区内。');
    }
    output = path.resolve(output);
    compiler = path.resolve(compiler);
    const file = path.join(output, 'compile_commands.json');
    let database;
    try {
        database = JSON.parse((await readText(file))?.replace(/^\ufeff/, '') ?? 'null');
    } catch (error) {
        throw new Error(`无法读取编译数据库（${file}）。`, { cause: error });
    }
    const cxx = compiler.replace(/(gcc|clang|zcc)(\.exe)?$/i, (_, name, suffix = '') =>
        (name.toLowerCase() === 'gcc' ? 'g++' : name.toLowerCase() === 'zcc' ? 'z++' : 'clang++') + suffix);
    const drivers = [compiler];
    if (cxx !== compiler && (await fs.stat(cxx).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
    }))?.isFile()) drivers.push(cxx);
    if (drivers.some(driver => /[,?*\[\]\r\n]/.test(driver))) {
        throw new Error('编译器路径含有 clangd 查询规则不能用作字面路径的字符。');
    }
    if (!(await fs.stat(compiler)).isFile()) throw new Error(`找不到 HPM 编译器（${compiler}）。`);
    const matches = Array.isArray(database) && database.some(entry => {
        if (typeof entry?.directory !== 'string' || typeof entry.file !== 'string') return false;
        const driver = compileDriver(entry);
        return typeof driver === 'string' && relativeFile(source, path.resolve(entry.directory, entry.file)) &&
            drivers.some(candidate => path.relative(candidate, path.resolve(entry.directory, driver)) === '');
    });
    if (!matches) throw new Error(`compile_commands.json 缺失或与所选 HPM 应用和编译器不匹配（${file}）。请重新生成工程。`);
    // Set a workspace startup default while preserving the user's .clangd fragments.
    const settings = await workspaceFile(directory, '.vscode/settings.json');
    const before = await readText(settings.file);
    const after = editClangdArguments(before, output, drivers);
    return before === after ? [] : [{ file: settings.file, before, after }];
}

const recordId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const absentOrText = value => value === undefined || typeof value === 'string';

function createChangeHistory(storageDirectory) {
    const storage = path.resolve(storageDirectory);
    const historyDirectory = workspace => path.join(storage, createHash('sha256').update(workspace.key).digest('hex'));

    function summary(directory, entry) {
        return {
            id: entry.id, label: entry.label, time: entry.time,
            files: entry.changes.map(change => ({
                file: path.join(directory.root, change.file),
                action: change.before === undefined ? 'add' : change.after === undefined ? 'delete' : 'modify',
            })),
        };
    }

    async function load(directory, id) {
        const file = path.join(historyDirectory(directory), `${id}.json`);
        const text = await readText(file);
        if (text === undefined) throw new Error('当前工作区中找不到该变更记录。');
        const entry = JSON.parse(text);
        if (entry?.version !== 1 || entry.id !== id || entry.workspace !== directory.key ||
            typeof entry.label !== 'string' || typeof entry.time !== 'string' || !Array.isArray(entry.changes) ||
            !entry.changes.every(change => typeof change?.file === 'string' && absentOrText(change.before) && absentOrText(change.after))) {
            throw new Error('工作区变更记录格式无效。');
        }
        return entry;
    }

    return {
        async record(workspace, label, changes) {
            const directory = await openWorkspace(workspace);
            if (typeof label !== 'string' || !label.trim()) throw new Error('请提供变更记录名称。');
            const snapshots = [];
            const seen = new Set();
            for (const { file, before, after } of changes) {
                if (!absentOrText(before) || !absentOrText(after)) throw new Error('变更记录只支持 UTF-8 文本文件。');
                if (before === after) continue;
                const { relative } = await workspaceFile(directory, file);
                const key = windows ? relative.toLowerCase() : relative;
                if (seen.has(key)) throw new Error('一次操作不能重复记录同一个文件。');
                seen.add(key);
                snapshots.push({ file: relative, before, after });
            }
            if (!snapshots.length) return undefined;
            const id = randomUUID();
            const entry = { version: 1, workspace: directory.key, id, label, time: new Date().toISOString(), changes: snapshots };
            const store = historyDirectory(directory);
            await fs.mkdir(store, { recursive: true, mode: 0o700 });
            const temporary = path.join(store, `${id}.tmp`);
            try {
                await fs.writeFile(temporary, JSON.stringify(entry), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
                await fs.rename(temporary, path.join(store, `${id}.json`));
            } catch (error) {
                await fs.rm(temporary, { force: true }).catch(() => {});
                throw error;
            }
            return summary(directory, entry);
        },

        async list(workspace) {
            const directory = await openWorkspace(workspace);
            let names;
            try {
                names = await fs.readdir(historyDirectory(directory));
            } catch (error) {
                if (error.code === 'ENOENT') return [];
                throw error;
            }
            const ids = names.filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).filter(id => recordId.test(id));
            const entries = await Promise.all(ids.map(id => load(directory, id)));
            return entries.sort((left, right) => right.time.localeCompare(left.time) || right.id.localeCompare(left.id))
                .map(entry => summary(directory, entry));
        },

        async restore(workspace, id) {
            const directory = await openWorkspace(workspace);
            if (typeof id !== 'string' || !recordId.test(id)) throw new Error('变更记录编号无效。');
            const original = await load(directory, id);
            const inverse = [];
            for (const change of original.changes) {
                const { file } = await workspaceFile(directory, change.file);
                const current = await readText(file);
                if (current !== change.after) throw new Error(`文件在操作后已被修改（${file}）。请检查差异后再还原。`);
                inverse.push({ file, before: current, after: change.before });
            }
            return inverse;
        },
    };
}

module.exports = { parseGccDiagnostics, planClangd, createChangeHistory };
