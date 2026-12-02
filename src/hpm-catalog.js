'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const yaml = require('yaml');

async function readText(file) {
    try {
        return await fs.readFile(file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
        throw error;
    }
}

async function readYaml(file) {
    const content = await readText(file);
    if (content === undefined) return {};
    try {
        const data = yaml.parse(content, { version: '1.1' });
        return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch (error) {
        throw new Error(`读取 HPM SDK 的 YAML 文件失败（${file}）。\n${error.message}`, { cause: error });
    }
}

const strings = value => Array.isArray(value) ? value.map(item => String(item).trim()) : [];
const forward = value => path.sep === '\\' ? value.replaceAll('\\', '/') : value;

async function readEntries(directory) {
    try {
        const entries = await fs.readdir(directory, { withFileTypes: true });
        return entries.sort((left, right) => left.name.localeCompare(right.name));
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
        throw error;
    }
}

async function realPath(directory) {
    try {
        return await fs.realpath(directory);
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
        throw error;
    }
}

function inside(root, directory) {
    const relative = path.relative(root, directory);
    return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function documentation(sdk, directory) {
    const candidates = [];
    if (inside(sdk, directory)) {
        const relative = path.relative(sdk, directory);
        for (const language of ['zh', 'en']) {
            candidates.push(path.join(sdk, 'docs', 'output', language, 'html', relative, `README_${language}.html`));
        }
    }
    for (const name of ['README_zh.rst', 'README_zh.md', 'README_en.rst', 'README.md', 'README.rst']) {
        candidates.push(path.join(directory, name));
    }
    for (const file of candidates) {
        try {
            if ((await fs.stat(file)).isFile()) return file;
        } catch (error) {
            if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        }
    }
    return undefined;
}

async function socFeatures(sdk) {
    const features = new Map();
    const socRoot = path.join(sdk, 'soc');
    for (const series of await readEntries(socRoot)) {
        if (!series.isDirectory()) continue;
        const seriesPath = path.join(socRoot, series.name);
        for (const soc of await readEntries(seriesPath)) {
            if (!soc.isDirectory()) continue;
            const directory = path.join(seriesPath, soc.name);
            const modules = await readText(path.join(directory, 'soc_modules.list'));
            if (modules === undefined) continue;
            const header = await readText(path.join(directory, 'hpm_soc_ip_feature.h')) ?? '';
            const names = [...modules.matchAll(/^HPMSOC_HAS_HPMSDK_(\w+)/gm), ...header.matchAll(/^#define\s+HPM_(IP_FEATURE_\w+)\s+1\b/gm)];
            features.set(soc.name, names.map(([, name]) => name.toLowerCase()));
        }
    }
    return features;
}

async function readBoard(sdk, directory, custom, features) {
    const id = path.basename(directory);
    const filename = `${id}.yaml`;
    const files = (await readEntries(directory)).filter(entry => entry.isFile()).map(entry => entry.name);
    if (!files.includes(filename) || !files.includes('CMakeLists.txt')) return undefined;
    const yamlFile = path.join(directory, filename);
    const value = (await readYaml(yamlFile)).board;
    if (!value || typeof value !== 'object' || !value.soc) return undefined;
    const soc = String(value.soc);
    return {
        id,
        name: String(value.name || id),
        directory,
        yaml: yamlFile,
        soc,
        device: typeof value.device === 'string' ? value.device : undefined,
        openocdSoc: value['openocd-soc'],
        openocdProbe: value['openocd-probe'],
        features: [...strings(value.feature), ...(features.get(soc) ?? [])],
        ram: value['on-board-ram']?.type,
        excludedSamples: strings(value.excluded_samples),
        doc: await documentation(sdk, directory),
        custom,
        ...(custom ? { searchPath: path.dirname(directory) } : {}),
    };
}

async function readBoards(sdk, roots) {
    const boards = new Map();
    const features = await socFeatures(sdk);
    const builtIn = path.join(sdk, 'boards');
    for (const root of [builtIn, ...roots]) {
        const custom = path.relative(builtIn, root) !== '';
        const board = custom && await readBoard(sdk, root, custom, features);
        if (board) {
            if (!boards.has(root)) boards.set(root, board);
            continue;
        }
        for (const entry of await readEntries(root)) {
            if (!entry.isDirectory()) continue;
            const directory = path.join(root, entry.name);
            if (boards.has(directory)) continue;
            const found = await readBoard(sdk, directory, custom, features);
            if (found) boards.set(directory, found);
        }
    }
    return [...boards.values()];
}

function forcedBuildType(cmake) {
    let depth = 0;
    const commands = cmake.matchAll(/^\s*(if|endif|function|endfunction|macro|endmacro|set)\s*\(([^\n]*)/gim);
    for (const [, command, argumentsText] of commands) {
        const name = command.toLowerCase();
        if (name.startsWith('end')) depth = Math.max(0, depth - 1);
        else if (name !== 'set') depth++;
        else if (!depth) {
            const match = /^\s*HPM_BUILD_TYPE\s+"?([a-z0-9_]+)"?\s*\)\s*$/i.exec(argumentsText);
            if (match) return match[1].toLowerCase();
        }
    }
    return undefined;
}

async function readApplication(sdk, samples, directory) {
    const content = await readText(path.join(directory, 'CMakeLists.txt'));
    if (content === undefined) return undefined;
    const cmake = content.replace(/#\[(=*)\[[\s\S]*?\]\1\]|#[^\r\n]*/g, '');
    const packageCall = /^\s*find_package\s*\(\s*"?hpm-sdk"?(?=\s|\))/im.exec(cmake);
    if (!packageCall) return undefined;
    const custom = !inside(samples, directory);
    const shortName = path.basename(directory);
    const name = custom ? shortName : forward(path.relative(samples, directory));
    const metadata = await readYaml(path.join(directory, 'app.yaml'));
    const lockedType = forcedBuildType(cmake.slice(0, packageCall.index));
    return {
        id: custom ? directory : name,
        name,
        directory,
        custom,
        core1: shortName.toLowerCase() === 'core1' || lockedType === 'sec_core_img',
        forcedBuildType: lockedType,
        dependencies: strings(metadata.dependency),
        excludedBoards: strings(metadata.excluded_boards),
        excludedTargets: strings(metadata.excluded_targets),
        sdkPath: custom ? undefined : forward(path.relative(sdk, directory)),
        doc: await documentation(sdk, directory) ?? await documentation(sdk, path.dirname(directory)),
    };
}

async function readApplications(sdk, roots) {
    const applications = [];
    const visited = new Set();
    const samples = path.join(sdk, 'samples');
    async function scan(directory) {
        if (visited.has(directory)) return;
        visited.add(directory);
        const entries = await readEntries(directory);
        if (entries.some(entry => entry.name === 'CMakeCache.txt')) return;
        if (entries.some(entry => entry.name === 'CMakeLists.txt' && entry.isFile())) {
            const application = await readApplication(sdk, samples, directory);
            if (application) applications.push(application);
        }
        for (const entry of entries) {
            if (entry.isDirectory() && !entry.name.startsWith('.')) await scan(path.join(directory, entry.name));
        }
    }
    for (const root of [samples, ...roots]) await scan(root);
    return applications;
}

async function readCatalog(sdk, { boardRoots = [], appRoots = [] } = {}) {
    const canonical = roots => Promise.all(roots.map(realPath)).then(paths => paths.filter(Boolean));
    const root = await fs.realpath(sdk);
    const [boards, applications] = await Promise.all([
        canonical(boardRoots).then(roots => readBoards(root, roots)),
        canonical(appRoots).then(roots => readApplications(root, roots)),
    ]);
    return { boards, applications };
}

module.exports = { readYaml, readCatalog };
