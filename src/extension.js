'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { configureCmake, isSourceFile } = require('./cmake');
const { createPreviewSession } = require('./preview-session');
const { registerProjectTools } = require('./project-panel');
const { createChangeHistory, planClangd } = require('./developer-features');
const { registerSerialTools } = require('./hpm-serial');
const { registerDebugTools } = require('./hpm-debug-tools');

const command = 'hpmAssistant.configureCmake';
const scheme = 'hpm-cmake-preview';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const withoutBom = text => text.replace(/^\uFEFF/, '');

async function statIfPresent(file) {
    try {
        return await fs.stat(file);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
    }
}

async function findProject(folder) {
    const directory = folder.uri.fsPath;
    const app = path.basename(directory).toLowerCase() === 'app' ? directory : path.join(directory, 'app');
    if (!(await statIfPresent(path.join(app, 'src')))?.isDirectory()) return undefined;

    const actualApp = await fs.realpath(app);
    return {
        app: actualApp,
        projectName: path.basename(path.dirname(actualApp)),
    };
}

async function listSourceFiles(app, directory = 'src') {
    const entries = await fs.readdir(path.join(app, directory), { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
        const relative = directory + '/' + entry.name;
        if (entry.isDirectory()) {
            files.push(...await listSourceFiles(app, relative));
        } else if (entry.isFile() && isSourceFile(relative)) {
            files.push(relative);
        }
    }
    return files;
}

async function listProjects() {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
    const candidates = (await Promise.all(folders.map(findProject))).filter(Boolean);
    return [...new Map(candidates.map(project => [project.app, project])).values()];
}

async function chooseProject(preferredApp) {
    const projects = await listProjects();
    if (typeof preferredApp === 'string' && preferredApp) {
        const project = projects.find(candidate => path.relative(candidate.app, preferredApp) === '');
        if (!project) throw new Error('工作区中找不到所选 HPM 工程，请重新检测。');
        return project;
    }
    if (projects.length === 0) {
        throw new Error('请用 VS Code 打开包含 app/src 的 HPM 工程，或直接打开它的 app 文件夹。');
    }
    if (projects.length === 1) return projects[0];

    const choice = await vscode.window.showQuickPick(
        projects.map(project => ({ label: project.projectName, description: project.app, project })),
        { placeHolder: '选择要配置的 HPM 工程' },
    );
    return choice?.project;
}

async function readCmakeFile(file) {
    let bytes;
    try {
        bytes = await fs.readFile(file);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
    }
    try {
        return decoder.decode(bytes);
    } catch {
        throw new Error(path.basename(file) + ' 需要使用 UTF-8 编码才能安全生成预览。');
    }
}

async function assertUnchanged(uri, expected) {
    const current = await readCmakeFile(uri.fsPath);
    const editor = vscode.workspace.textDocuments.find(document => document.uri.fsPath === uri.fsPath);
    if (current !== expected || editor?.isDirty) {
        throw new Error(path.basename(uri.fsPath) + ' 已更改或有未保存内容，请保存后重新预览。');
    }
}

async function prepareConfiguration(project) {
    const uri = vscode.Uri.file(path.join(project.app, 'CMakeLists.txt'));
    const board = path.join(path.dirname(project.app), 'board');
    const [previous, sources, boardYaml, boardPinmux, appPinmux] = await Promise.all([
        readCmakeFile(uri.fsPath),
        listSourceFiles(project.app),
        statIfPresent(path.join(board, 'board.yaml')),
        statIfPresent(path.join(board, 'generated', 'pinmux.c')),
        statIfPresent(path.join(project.app, 'generated', 'pinmux.c')),
    ]);
    const localBoard = boardYaml?.isFile() ?? false;
    const hasBoardPinmux = boardPinmux?.isFile() ?? false;
    const boardCmake = localBoard && hasBoardPinmux ? await readCmakeFile(path.join(board, 'CMakeLists.txt')) : undefined;
    await assertUnchanged(uri, previous);
    const configured = configureCmake(previous, {
        ...project,
        sources,
        localBoard,
        boardPinmux: hasBoardPinmux,
        appPinmux: appPinmux?.isFile() ?? false,
        boardCmake,
    });
    return { uri, project, previous, configured };
}

async function applyConfiguration({ uri, previous: before, configured: after }) {
    await assertUnchanged(uri, before);
    if (after === undefined) {
        await fs.unlink(uri.fsPath);
        return;
    }
    if (before === undefined) {
        await fs.mkdir(path.dirname(uri.fsPath), { recursive: true });
        await fs.writeFile(uri.fsPath, after, { flag: 'wx' });
        return;
    }

    const document = await vscode.workspace.openTextDocument(uri);
    if (document.isDirty || document.getText() !== withoutBom(before)) {
        throw new Error('编辑器中的文件与预览时的内容不同，请重新预览。');
    }
    const edit = new vscode.WorkspaceEdit();
    const range = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
    edit.replace(uri, range, withoutBom(after));
    if (!(await vscode.workspace.applyEdit(edit)) || !(await document.save())) {
        throw new Error('文件保存失败，请检查编辑器中的文件状态。');
    }
}

function activate(context) {
    const previews = new Map();
    const history = createChangeHistory(context.globalStorageUri.fsPath);
    const localFolders = () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
    const nested = (root, target) => {
        const relative = path.relative(root, target);
        return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    };
    const realPath = file => fs.realpath(file).catch(() => file);
    async function workspaceFor(file) {
        if (!file) return undefined;
        const [target, folders] = await Promise.all([
            realPath(file),
            Promise.all(localFolders().map(folder => realPath(folder.uri.fsPath))),
        ]);
        return folders.filter(folder => nested(folder, target)).sort((a, b) => b.length - a.length)[0];
    }
    let sequence = 0;
    let commandPending = false;
    async function showDiff({ uri, previous, configured, label }) {
            const key = String(sequence++);
            const previewUri = side => vscode.Uri.from({ scheme, authority: side, path: '/' + path.basename(uri.fsPath), query: key });
            const original = previewUri('original');
            const generated = previewUri('generated');
            previews.set(original.toString(), withoutBom(previous ?? ''));
            previews.set(generated.toString(), withoutBom(configured ?? ''));
            const release = () => {
                previews.delete(original.toString());
                previews.delete(generated.toString());
            };
            try {
                await vscode.commands.executeCommand(
                    'vscode.diff', original, generated, 'HPM助手 · ' + label,
                    { preview: false },
                );
            } catch (error) {
                release();
                throw error;
            }
            return async cancel => {
                release();
                if (cancel) {
                    const tab = vscode.window.tabGroups.all.flatMap(group => group.tabs).find(candidate =>
                        candidate.input instanceof vscode.TabInputTextDiff &&
                        candidate.input.modified.toString() === generated.toString());
                    if (tab) await vscode.window.tabGroups.close(tab, true);
                }
            };
    }
    async function record(workspace, label, changes) {
        if (!workspace) return;
        try {
            await history.record(workspace, label, changes);
        } catch (error) {
            void vscode.window.showWarningMessage('文件已保存，HPM助手 未能记录历史。' + error.message);
        }
    }
    const session = createPreviewSession({
        prepare: prepareConfiguration,
        write: async configuration => {
            await applyConfiguration(configuration);
            const { uri, previous, configured } = configuration;
            await record(await workspaceFor(uri.fsPath), '登记 CMake 源码', [{ file: uri.fsPath, before: previous, after: configured }]);
        },
        show: configuration => showDiff({ ...configuration, label: configuration.project.projectName + ' · CMakeLists.txt' }),
    });

    async function reviewChanges(workspace, label, loadChanges) {
        if (commandPending) throw new Error('请先完成当前的 HPM助手 配置预览。');
        commandPending = true;
        const views = [];
        let applied = false;
        try {
            const changes = await loadChanges();
            if (!changes.length) return '配置已是最新。';
            for (const change of changes) {
                views.push(await showDiff({
                    uri: vscode.Uri.file(change.file), previous: change.before, configured: change.after,
                    label: label + ' · ' + path.relative(workspace, change.file),
                }));
            }
            const apply = '应用改动';
            const answer = await vscode.window.showInformationMessage('请检查差异预览，确认后应用。', apply, '取消');
            if (answer !== apply) return '已取消改动。';
            const fresh = await loadChanges();
            if (JSON.stringify(fresh) !== JSON.stringify(changes)) throw new Error('文件或构建配置已变化，请重新预览。');
            for (const change of changes) await assertUnchanged(vscode.Uri.file(change.file), change.before);
            for (const change of changes) {
                await applyConfiguration({ uri: vscode.Uri.file(change.file), previous: change.before, configured: change.after });
            }
            applied = true;
            await record(workspace, label, changes);
            return label + '完成。';
        } finally {
            commandPending = false;
            await Promise.all(views.map(release => release(!applied)));
        }
    }

    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(scheme, {
            provideTextDocumentContent: uri => previews.get(uri.toString()) ?? '',
        }),
        vscode.commands.registerCommand(command, async preferredApp => {
            if (commandPending) {
                void vscode.window.showInformationMessage('请先完成当前的 HPM助手 配置预览。');
                return;
            }
            commandPending = true;
            try {
                const project = await chooseProject(preferredApp);
                if (!project) return;
                const preview = await session.begin(project);
                if (!preview) {
                    void vscode.window.showInformationMessage('HPM助手：CMakeLists.txt 已是最新配置。');
                    return;
                }

                const apply = '应用改动';
                let answer;
                try {
                    answer = await vscode.window.showInformationMessage(
                        '请检查 CMakeLists.txt 的差异预览，确认后应用。', apply, '取消',
                    );
                } catch (error) {
                    await session.cancel(preview);
                    throw error;
                }
                if (answer === apply) {
                    await session.apply(preview);
                    const { uri: file, previous } = preview.configuration;
                    void vscode.window.showInformationMessage('HPM助手：已保存 ' + vscode.workspace.asRelativePath(file) + '。');
                    return { created: previous === undefined };
                } else {
                    await session.cancel(preview);
                }
            } catch (error) {
                void vscode.window.showErrorMessage('HPM助手：' + error.message);
            } finally {
                commandPending = false;
            }
        }),
    );
    const graphs = registerSerialTools(context);
    const project = registerProjectTools(context, {
        graphs,
        listProjects,
        configureSources: app => vscode.commands.executeCommand(command, app),
        workspaceFor,
        activeHpm: async () => {
            const editor = vscode.window.activeTextEditor;
            if (editor && editor.document.uri.scheme !== 'file') return false;
            const folders = editor
                ? [vscode.workspace.getWorkspaceFolder(editor.document.uri)].filter(Boolean) : localFolders();
            if (folders.length !== 1) return false;
            const project = await findProject(folders[0]);
            const source = project && await readCmakeFile(path.join(project.app, 'CMakeLists.txt'));
            return Boolean(source && /^\s*find_package\s*\(\s*"?hpm-sdk(?:["\s)])/im.test(source));
        },
        configureClangd: async ({ source, output, compiler }) => {
            const workspace = await workspaceFor(source);
            if (!workspace) throw new Error('请将该 HPM 应用所在文件夹加入 VS Code 工作区。');
            return reviewChanges(workspace, '配置 clangd', () => planClangd({ workspace, source, output, compiler }));
        },
        listHistory: workspace => history.list(workspace),
        restoreHistory: (workspace, id) => reviewChanges(workspace, '恢复历史改动', () => history.restore(workspace, id)),
    });
    graphs.onStop(() => project.liveWatch?.stopGraph());
    registerDebugTools(context, {
        getAccess: core => project.getLiveAccess(core),
        getCores: () => project.getLiveCores(),
        onSessionChange: project.liveChanges.event,
    });
}

module.exports = { activate };
