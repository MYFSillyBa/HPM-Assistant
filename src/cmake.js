'use strict';

const { posix } = require('node:path');

const beginMarker = '# BEGIN HPM ASSISTANT';
const endMarker = '# END HPM ASSISTANT';
const blockCommands = new Set(['if', 'foreach', 'while', 'function', 'macro', 'block']);
const sourceExtensions = ['c', 'C', 'cc', 'cpp', 'cxx', 's', 'S'];
const appPinmuxPath = 'generated/pinmux.c';
const boardPinmuxPath = '../board/' + appPinmuxPath;

function isSourceFile(file) {
    return sourceExtensions.includes(posix.extname(file).slice(1));
}

function sourceLine(command, file) {
    if (/[$";\\\r\n]/.test(file)) {
        throw new Error('源码路径包含 HPM SDK 无法安全处理的字符：' + file);
    }
    return command + '(' + (/^[A-Za-z0-9_.+/-]+$/.test(file) ? file : '"' + file + '"') + ')';
}

function sourceLines(files, addAppEntry) {
    const main = addAppEntry && (files.find(file => /^src\/main\.(?:c|C|cc|cpp|cxx)$/.test(file)) ??
        files.find(file => /^main\.(?:c|C|cc|cpp|cxx)$/.test(posix.basename(file))) ??
        files.find(file => file.startsWith('src/')));
    return [
        ...(main ? [sourceLine('sdk_app_src', main)] : []),
        ...files.filter(file => file !== main).map(file => sourceLine('sdk_src', file)),
    ];
}

function createCmake({ projectName, localBoard }, files) {
    const name = projectName.replace(/[^A-Za-z0-9_.+-]+/g, '_').replace(/^[^A-Za-z0-9]+/, '') || 'hpm_app';
    const lines = ['cmake_minimum_required(VERSION 3.13)', 'set(CMAKE_EXPORT_COMPILE_COMMANDS ON)'];
    if (localBoard) {
        lines.push(
            'get_filename_component(hpm_assistant_board_root "${CMAKE_CURRENT_SOURCE_DIR}/.." ABSOLUTE)',
            'set(BOARD board CACHE STRING "HPM board name")',
            'set(BOARD_SEARCH_PATH "${hpm_assistant_board_root}" CACHE PATH "HPM custom board search path")',
        );
    }
    return lines.concat(
        'find_package(hpm-sdk REQUIRED HINTS $ENV{HPM_SDK_BASE})',
        '',
        'project(' + name + ')',
        '',
        sourceLines(files, true),
        '',
        'generate_ide_projects()',
        '',
    ).join('\n');
}

function readCmake(text) {
    // Quotes and bracket arguments are tokens, so their parentheses and comments stay inert.
    const lexer = /#?\[(=*)\[[\s\S]*?\]\1\]|#[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[()]|[^\s()[#"\\]+|\[|\s+/gy;
    const commands = [];
    const markers = [];
    let depth = 0;

    function nextToken(collectMarkers = false) {
        while (lexer.lastIndex < text.length) {
            const token = lexer.exec(text);
            if (!token) {
                throw new Error('无法安全读取现有 CMakeLists.txt 的引号或转义。');
            }
            if (/^\s/.test(token[0])) {
                continue;
            }
            if (!token[0].startsWith('#')) {
                return token;
            }
            const marker = token[0].trimEnd();
            if (collectMarkers && (marker === beginMarker || marker === endMarker)) {
                markers.push({ marker, depth, start: token.index, end: lexer.lastIndex });
            }
        }
        return undefined;
    }

    for (let name = nextToken(true); name; name = nextToken(true)) {
        const open = nextToken();
        if (!/^[a-z_][a-z0-9_]*$/i.test(name[0]) || open?.[0] !== '(') {
            throw new Error('无法安全读取现有 CMakeLists.txt 的命令。');
        }
        const tokens = [];
        let parentheses = 1;
        let close;
        while (parentheses > 0) {
            close = nextToken();
            if (!close) {
                throw new Error('无法安全读取现有 CMakeLists.txt 的括号。');
            }
            if (close[0] === '(') parentheses++;
            if (close[0] === ')') parentheses--;
            if (parentheses > 0) tokens.push(close);
        }

        const command = name[0].toLowerCase();
        if (command.startsWith('end') && blockCommands.has(command.slice(3))) depth--;
        commands.push({
            name: command,
            args: text.slice(open.index + 1, close.index),
            tokens,
            start: name.index,
            end: lexer.lastIndex,
            depth,
        });
        if (blockCommands.has(command)) depth++;
    }
    if (depth !== 0 || commands.some(command => command.depth < 0)) {
        throw new Error('无法安全读取现有 CMakeLists.txt 的控制语句。');
    }
    return { commands, markers };
}

function literalPath(token) {
    const value = token.replace(/^"(.*)"$/, '$1').replace(/^\$\{(?:CMAKE_CURRENT_SOURCE_DIR|APP_SRC_DIR)\}\//, '');
    return /^[^$\r\n";\\()<>?*\[\]]+$/.test(value) ? posix.normalize(value) : undefined;
}

function registrations(commands) {
    return commands.filter(command => {
        if (/^sdk_(?:app_)?src(?:$|_)/.test(command.name)) return true;
        return command.name === 'target_sources' &&
            ['app', 'hpm_sdk_lib', '${HPM_SDK_LIB}'].includes(command.tokens[0]?.[0]);
    }).map(command => {
        const skipFirst = command.name === 'target_sources' || /_(?:ifdef|ifndef)$/.test(command.name);
        const tokens = command.tokens.slice(skipFirst ? 1 : 0);
        return { command, tokens, paths: tokens.map(token => literalPath(token[0])) };
    });
}

function sourceKey(file, base) {
    if (base && !posix.isAbsolute(file) && !/^[a-z]:\//i.test(file)) {
        file = posix.join(base.replaceAll('\\', '/'), file);
    }
    const normalized = posix.normalize(file);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function sourceFiles(options) {
    const files = [...new Set((options.sources ?? []).filter(isSourceFile))].sort();
    if (options.localBoard && options.boardPinmux && !options.appPinmux) {
        const ownedByBoard = options.boardCmake && registrations(readCmake(options.boardCmake).commands)
            .some(({ paths }) => paths.includes(appPinmuxPath));
        if (!ownedByBoard) files.push(boardPinmuxPath);
    }
    return files;
}

function wholeLine(text, { start, end }) {
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    const newline = text.indexOf('\n', end);
    const lineEnd = newline === -1 ? text.length : newline + 1;
    if (/^[ \t]*$/.test(text.slice(lineStart, start)) && /^\s*$/.test(text.slice(end, lineEnd))) {
        return { start: lineStart, end: lineEnd };
    }
    return { start, end };
}

function updateCmake(original, options, files) {
    const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
    const text = original.slice(bom.length);
    const newline = text.match(/\r?\n/)?.[0] ?? '\n';
    const { commands, markers } = readCmake(text);
    const packages = commands.filter(command => command.name === 'find_package' &&
        /^\s*(?:hpm-sdk|"hpm-sdk")(?=\s|$)/.test(command.args));
    const projects = commands.filter(command => command.name === 'project');
    if (packages.length !== 1 || projects.length !== 1 || packages[0].depth !== 0 ||
        projects[0].depth !== 0 || packages[0].end > projects[0].start) {
        throw new Error('无法安全识别 HPM SDK 的 find_package(...) 和 project(...)。');
    }
    const project = projects[0];
    const exportCommand = commands.find(command => command.name === 'generate_ide_projects' && command.depth === 0);
    const limit = exportCommand?.start ?? text.length;
    const edits = [];
    let managed;

    if (markers.length > 0) {
        const [begin, end] = markers;
        if (markers.length !== 2 || begin.marker !== beginMarker || end.marker !== endMarker ||
            begin.depth !== 0 || end.depth !== 0 || begin.start < project.end || end.end > limit) {
            throw new Error('HPM助手配置标记不完整或位置有误。');
        }
        managed = { start: wholeLine(text, begin).start, end: wholeLine(text, end).end };
    }

    const handWritten = managed ? commands.filter(command => command.start < managed.start || command.end > managed.end) : commands;
    const declared = registrations(handWritten);
    const registered = new Set();
    for (const { command, paths, tokens } of declared) {
        paths.forEach((file, index) => {
            if (!file) return;
            if (file === appPinmuxPath && command.name === 'sdk_src' && command.depth === 0 &&
                options.localBoard && options.boardPinmux && !options.appPinmux &&
                /^"?(\.\/)?generated\/pinmux\.c"?$/.test(tokens[index][0])) {
                const token = tokens[index];
                edits.push({
                    start: token.index,
                    end: token.index + token[0].length,
                    replacement: token[0].replace(appPinmuxPath, boardPinmuxPath),
                });
                file = boardPinmuxPath;
            }
            registered.add(sourceKey(file, options.app));
        });
    }
    const missing = files.filter(file => !registered.has(sourceKey(file, options.app)));
    const ambiguous = declared.find(({ paths, command }) => paths.includes(undefined) || command.name.includes('_glob'));
    if (missing.length && ambiguous) {
        throw new Error('无法安全判断手写的 ' + ambiguous.command.name + '(...) 已登记哪些源码。');
    }

    const hasAppSources = declared.some(({ command }) => command.name.startsWith('sdk_app_src') ||
        (command.name === 'target_sources' && command.tokens[0][0] === 'app'));
    const lines = sourceLines(missing, Boolean(managed) && !hasAppSources);
    if (managed) {
        edits.push({ ...managed, replacement: lines.length ? lines.join(newline) + newline : '' });
    } else if (lines.length) {
        const last = declared.map(({ command }) => command)
            .filter(command => command.depth === 0 && command.start >= project.end && command.end <= limit).pop();
        const nextLine = last && text.indexOf('\n', last.end);
        const at = last ? (nextLine === -1 ? text.length : nextLine + 1) :
            (exportCommand ? wholeLine(text, exportCommand).start : text.length);
        const separator = text.slice(0, at).endsWith('\n') ? '' : newline;
        edits.push({ start: at, end: at, replacement: separator + lines.join(newline) + newline });
    }

    let updated = text;
    for (const { start, end, replacement } of edits.sort((left, right) => right.start - left.start)) {
        updated = updated.slice(0, start) + replacement + updated.slice(end);
    }
    return bom + updated;
}

function configureCmake(current, options) {
    const files = sourceFiles(options);
    return current === undefined ? createCmake(options, files) : updateCmake(current, options, files);
}

module.exports = { configureCmake, isSourceFile };
