'use strict';

const vscode = require('vscode');

const viewId = 'hpmAssistant.navigation';
const commandId = 'hpmAssistant.openProjectTools';
const pages = new Set(['overview', 'project', 'tools', 'diagnostics']);
const groups = {
    project: [
        { id: 'build', label: '构建与输出', icon: 'settings-gear', page: 'project', focus: 'build-settings' },
        { id: 'sources', label: '源码登记', icon: 'new-file', page: 'project', focus: 'source-settings' },
    ],
    tools: [
        { id: 'environment', label: 'SDK 和工具链', icon: 'tools', page: 'tools', focus: 'environment-settings' },
    ],
    diagnostics: [
        { id: 'probe', label: '探针与 GDB', icon: 'debug-alt', page: 'diagnostics', focus: 'probe-settings' },
    ],
};
const panels = [
    { id: 'overview', label: '工作台', icon: 'home', page: 'overview' },
    { id: 'project', label: '工程管理', icon: 'project', group: 'project' },
    { id: 'tools', label: '开发环境', icon: 'tools', group: 'tools' },
    { id: 'diagnostics', label: '调试诊断', icon: 'debug-alt', group: 'diagnostics' },
];

class WorkbenchNavigation {
    constructor() {
        this.changes = new vscode.EventEmitter();
        this.onDidChangeTreeData = this.changes.event;
    }

    getChildren(node) {
        if (node) return groups[node.group] ?? [];
        const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
        return [
            {
                id: 'workspace',
                label: folders[0]?.name ?? '未打开本地工程',
                icon: 'root-folder',
                description: folders.length > 1 ? folders.length + ' 个工作区' : undefined,
                tooltip: folders.map(folder => folder.uri.fsPath).join('\n'),
            },
            ...panels,
        ];
    }

    getTreeItem(node) {
        const state = node.group ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None;
        const item = new vscode.TreeItem(node.label, state);
        item.id = node.id;
        item.iconPath = new vscode.ThemeIcon(node.icon);
        item.description = node.description;
        item.tooltip = node.tooltip;
        if (node.page) item.command = { command: commandId, title: node.label, arguments: [node.page, node.focus] };
        return item;
    }

    refresh() {
        this.changes.fire();
    }

    dispose() {
        this.changes.dispose();
    }
}

module.exports = { WorkbenchNavigation, viewId, commandId, pages };
