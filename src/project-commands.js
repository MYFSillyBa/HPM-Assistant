'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

function runProcess({ executable, args, cwd, env }, onOutput = () => {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        for (const stream of [child.stdout, child.stderr]) {
            stream.setEncoding('utf8');
            stream.on('data', onOutput);
        }
        child.once('error', reject);
        child.once('close', (code, signal) => {
            if (code === 0) resolve();
            else reject(new Error(path.basename(executable) + ' 执行失败，退出状态 ' + (code ?? signal) + '。'));
        });
    });
}

function samePath(actual, expected) {
    if (!actual || !expected) return !actual && !expected;
    return path.relative(actual, expected) === '';
}

const fileApi = output => path.join(output, '.cmake', 'api', 'v1');
const queryParts = ['.cmake', 'api', 'v1', 'query', 'client-hpm-assistant'];

async function requestCodeModel(output) {
    const directory = path.join(output, ...queryParts);
    await fs.mkdir(directory, { recursive: true });
    try {
        await fs.writeFile(path.join(directory, 'codemodel-v2'), '', { flag: 'wx' });
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }
}

async function isCleanBuildOutput(output) {
    let directory = output;
    for (const segment of queryParts) {
        const entries = await fs.readdir(directory, { withFileTypes: true });
        if (entries.length === 0) return true;
        if (entries.length !== 1 || entries[0].name !== segment || !entries[0].isDirectory()) return false;
        directory = path.join(directory, segment);
    }
    const entries = await fs.readdir(directory, { withFileTypes: true });
    return entries.length === 0 ||
        (entries.length === 1 && entries[0].name === 'codemodel-v2' && entries[0].isFile());
}

async function codeModelFirmware(plan) {
    const reply = path.join(fileApi(plan.output), 'reply');
    let indices;
    try {
        indices = (await fs.readdir(reply)).filter(name => /^index-.*\.json$/.test(name)).sort();
    } catch (error) {
        if (error.code === 'ENOENT') return undefined;
        throw error;
    }
    const newest = indices.at(-1);
    if (!newest) return undefined;
    const read = async name => {
        if (typeof name !== 'string' || !/^[^/\\:]+\.json$/.test(name)) {
            throw new Error('CMake File API 的文件引用无效，请重新生成工程。');
        }
        return JSON.parse(await fs.readFile(path.join(reply, name), 'utf8'));
    };
    const index = await read(newest);
    const ref = index.objects?.find(entry => entry.kind === 'codemodel' && entry.version?.major === 2);
    if (!ref) return undefined;
    const model = await read(ref.jsonFile);
    if (!samePath(model.paths?.source, plan.application.directory) || !samePath(model.paths?.build, plan.output)) {
        throw new Error('CMake File API 的应用或输出目录与当前选择不符，请重新生成工程。');
    }
    const configs = model.configurations ?? [];
    const config = configs.find(item => item.name?.toLowerCase() === plan.profile) ??
        (configs.length === 1 && configs[0].name === '' ? configs[0] : undefined);
    if (!config) throw new Error('CMake File API 没有当前编译配置，请重新生成工程。');

    const output = await fs.realpath(plan.output);
    const insideOutput = file => {
        const relative = path.relative(output, file);
        return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    };
    const targets = await Promise.all(config.targets.map(target => read(target.jsonFile)));
    const entries = targets.filter(target => target.type === 'EXECUTABLE').flatMap(target => target.artifacts ?? []);
    const files = await Promise.all(entries.map(async entry => {
        if (typeof entry.path !== 'string' || !/\.elf$/i.test(entry.path)) return undefined;
        const file = path.resolve(output, entry.path);
        if (!insideOutput(file)) return undefined;
        try {
            const actual = await fs.realpath(file);
            return insideOutput(actual) && (await fs.stat(actual)).isFile() ? actual : undefined;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            return undefined;
        }
    }));
    return [...new Set(files.filter(Boolean))].sort();
}

async function findFirmware(plan) {
    let cacheData;
    try {
        cacheData = await fs.readFile(path.join(plan.output, 'CMakeCache.txt'), 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw new Error('当前输出目录还没有构建记录，请先编译。');
    }
    const cache = new Map([...cacheData.matchAll(/^([^#/\r\n][^:\r\n]*):[^=\r\n]*=([^\r\n]*)$/gm)]
        .map(([, name, value]) => [name, value]));
    if (cache.get('BOARD') !== (plan.board.id ?? plan.board.name) ||
        cache.get('HPM_BUILD_TYPE') !== plan.buildType ||
        cache.get('CMAKE_BUILD_TYPE')?.toLowerCase() !== plan.profile ||
        !samePath(cache.get('CMAKE_HOME_DIRECTORY'), plan.application.directory) ||
        !samePath(cache.get('BOARD_SEARCH_PATH'), plan.board.searchPath)) {
        throw new Error('输出目录的构建参数与当前选择不同，请先编译当前配置。');
    }
    const modeled = await codeModelFirmware(plan);
    if (modeled?.length) return modeled;
    if (modeled) throw new Error('当前 CMake 目标尚未生成 ELF 固件，请先编译。');
    const directory = path.join(plan.output, 'output');
    try {
        const [graph, entries] = await Promise.all([
            fs.readFile(path.join(plan.output, 'build.ninja'), 'utf8'),
            fs.readdir(directory, { withFileTypes: true }),
        ]);
        // Use current CMake link targets so old ELFs left in output cannot be selected.
        const outputs = new Set([...graph.matchAll(/^build +output[\\/]((?:[^\s:$/\\]|\$[ $:])+\.elf): +\w+_EXECUTABLE_LINKER_\S+/gmi)]
            .map(([, target]) => target.replace(/\$([ $:])/g, '$1')));
        const files = entries.filter(entry => entry.isFile() && outputs.has(entry.name))
            .map(entry => path.join(directory, entry.name)).sort();
        if (files.length) return files;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    throw new Error('当前输出目录没有 ELF 固件，请先编译。');
}

function suggestOutput({ board, application, buildType, profile, parent, folder, defaultParent }) {
    if (!board || !application || !buildType || !profile) return '';
    const suffix = [board.id ?? board.name, buildType, profile].join('_');
    const app = (application.name ?? path.basename(application.directory)).replace(/[<>:"/\\|?*\s]+/g, '_');
    if (folder && (/^[.\s]+$|[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(folder) ||
        /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:[.]|$)/i.test(folder))) {
        throw new Error('输出文件夹名称无效，请输入一个普通的文件夹名称。');
    }
    if (parent) return path.join(parent, folder || app + '_' + suffix);
    if (application.custom) return path.join(application.directory, folder || suffix);
    return path.join(defaultParent, folder || app + '_' + suffix);
}

async function findIdeFiles(output, ide) {
    const suffix = ide === 'segger' ? /\.emproject$/i : /\.eww$/i;
    const directory = path.join(output, ide === 'segger' ? 'segger_embedded_studio' : 'iar_embedded_workbench');
    try {
        const files = (await fs.readdir(directory)).filter(name => suffix.test(name));
        if (files.length) return files.map(name => path.join(directory, name)).sort();
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    throw new Error('当前输出目录里没有对应的 IDE 工程，请先生成工程。');
}

module.exports = { findFirmware, findIdeFiles, isCleanBuildOutput, requestCodeModel, runProcess, suggestOutput };
