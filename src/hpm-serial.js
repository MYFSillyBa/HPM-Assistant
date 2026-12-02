'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const vscode = require('vscode');
const { SerialTerminal } = require('../vendor/serial/terminal');

const terminalKey = 'hpmAssistant.serialTerminal.v1';
const defaults = { port: '', baud: '115200', displayMode: 'text', sendMode: 'text', newline: 'none', timestamps: true };
const actions = {
    refresh: '正在刷新串口列表…', open: '正在打开串口…', close: '正在关闭串口…', send: '正在发送…',
};

function normalize(settings = {}) {
    settings ??= {};
    const result = { ...defaults };
    if (typeof settings.port === 'string' && settings.port.length <= 1024) result.port = settings.port;
    if (typeof settings.baud === 'string' && settings.baud.length <= 12) result.baud = settings.baud;
    if (settings.displayMode === 'hex') result.displayMode = 'hex';
    if (settings.sendMode === 'hex') result.sendMode = 'hex';
    if (['lf', 'cr', 'crlf'].includes(settings.newline)) result.newline = settings.newline;
    if (typeof settings.timestamps === 'boolean') result.timestamps = settings.timestamps;
    return result;
}

function resource(context, ...segments) {
    return vscode.Uri.joinPath(context.extensionUri, 'media', ...segments);
}

class TerminalPanel {
    constructor(context, panel, previousClose) {
        this.context = context;
        this.panel = panel;
        this.previousClose = previousClose;
        this.options = normalize(context.workspaceState.get(terminalKey));
        this.message = '串口未连接。';
        this.kind = 'normal';
        this.lastRecord = 0;
        this.session = new SerialTerminal({
            onChange: () => {
                if (!this.busy && !this.session.connected) this.feedback('串口连接已关闭。');
                this.publish();
            },
            onRecord: () => {
                if (!this.disposed) this.pendingLog ??= setTimeout(() => this.flushLog(false), 80);
            },
            onError: error => this.fail(error),
        });
    }

    attach() {
        this.messages = this.panel.webview.onDidReceiveMessage(message => {
            void this.receive(message).catch(error => this.fail(error));
        });
        const webview = this.panel.webview;
        const template = fs.readFileSync(resource(this.context, 'serial', 'index.html').fsPath, 'utf8');
        const tokens = {
            CSP: webview.cspSource,
            NONCE: randomUUID(),
            STYLE: webview.asWebviewUri(resource(this.context, 'serial', 'style.css')),
            SCRIPT: webview.asWebviewUri(resource(this.context, 'serial', 'app.js')),
        };
        webview.html = template.replace(/@@(CSP|NONCE|STYLE|SCRIPT)@@/g, (_, name) => tokens[name]);
    }

    post(event) {
        if (!this.disposed) void this.panel.webview.postMessage(event);
    }

    feedback(message, kind = 'normal') {
        this.message = message;
        this.kind = kind;
    }

    fail(error) {
        this.feedback(error instanceof Error ? error.message : String(error), 'error');
        this.publish();
    }

    publish() {
        this.post({
            type: 'state', ports: this.session.ports, settings: this.options, connected: this.session.connected,
            busy: Boolean(this.busy), stats: this.session.stats,
            message: this.busy ?? this.message, kind: this.busy ? 'normal' : this.kind,
        });
    }

    flushLog(replace) {
        clearTimeout(this.pendingLog);
        this.pendingLog = undefined;
        const { displayMode, timestamps } = this.options;
        const text = this.session.transcript(displayMode, timestamps, replace ? 0 : this.lastRecord);
        this.lastRecord = this.session.sequence;
        this.post({ type: 'log', replace, text, stats: this.session.stats });
    }

    updateSettings(settings) {
        const next = normalize(settings);
        if (this.session.connected || this.busy) {
            next.port = this.options.port;
            next.baud = this.options.baud;
        }
        const reformatted = next.displayMode !== this.options.displayMode || next.timestamps !== this.options.timestamps;
        this.options = next;
        void this.context.workspaceState.update(terminalKey, next).then(undefined, error => this.fail(error));
        if (reformatted) this.flushLog(true);
    }

    async refresh() {
        await this.session.refresh();
        if (this.session.connected) {
            this.feedback(this.options.port + ' · ' + this.options.baud + ' baud');
            return;
        }
        const { ports } = this.session;
        if (!ports.some(port => port.path === this.options.port)) {
            this.options.port = ports.length === 1 ? ports[0].path : '';
        }
        this.feedback(ports.length ? '串口未连接。' : '未检测到串口设备。');
    }

    async run(action, message) {
        if (action === 'refresh') {
            await this.refresh();
        } else if (action === 'open') {
            await this.previousClose;
            if (this.disposed) return;
            if (await this.session.connect(this.options.port, this.options.baud)) {
                this.feedback(this.options.port + ' · ' + this.options.baud + ' baud');
            }
        } else if (action === 'close') {
            await this.session.close();
            this.feedback('串口已关闭。');
        } else if (action === 'send') {
            await this.session.send(message.text, this.options.sendMode, this.options.newline);
        }
    }

    async exportLog() {
        const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
        const filename = 'hpm-serial.log';
        const uri = await vscode.window.showSaveDialog({
            filters: { '串口日志': ['log', 'txt'] },
            defaultUri: folder && vscode.Uri.joinPath(folder, filename),
        });
        if (uri) {
            const { displayMode, timestamps } = this.options;
            await vscode.workspace.fs.writeFile(uri, Buffer.from(this.session.transcript(displayMode, timestamps), 'utf8'));
        }
    }

    async receive(message) {
        if (this.disposed || !message || typeof message.action !== 'string') return;
        let { action } = message;
        if (action === 'export') {
            await this.exportLog();
            return;
        }
        if (action === 'clear') {
            this.session.clear();
            this.flushLog(true);
            return;
        }
        if (action === 'options') {
            this.updateSettings(message.settings);
            this.publish();
            return;
        }
        if (this.busy) return;
        if (action === 'ready') {
            this.flushLog(true);
            action = 'refresh';
        } else if (Object.hasOwn(actions, action)) {
            this.updateSettings(message.settings);
        } else {
            return;
        }
        this.busy = actions[action];
        this.publish();
        try {
            await this.run(action, message);
        } catch (error) {
            this.fail(error);
        } finally {
            this.busy = undefined;
            this.publish();
        }
    }

    async dispose() {
        this.disposed = true;
        this.messages?.dispose();
        clearTimeout(this.pendingLog);
        await this.session.close();
    }
}

const signalLabels = new Map([
    ['导出 JSON', 'Export JSON'], ['载入 CSV', 'Load CSV'], ['载入', 'Load'], ['载入配置', 'Load configuration'],
    ['载入 CSV 会替换当前采样并断开设备。', 'Loading CSV replaces the current samples and disconnects the device.'],
    ['发送原始文件', 'Send raw file'], ['保存记录 CSV', 'Save recording CSV'], ['保存数据', 'Save samples'],
    ['选择 Demo 文件夹', 'Select demonstration folder'], ['选择模型', 'Select model'], ['选择背景图', 'Select background image'],
    ['保存截图', 'Save screenshot'],
]);

function registerSerialTools(context) {
    const output = vscode.window.createOutputChannel('HPM助手 · 串口与波形');
    let disposed = false;
    const log = error => {
        if (!disposed) output.appendLine(error instanceof Error ? error.message : String(error));
    };
    const report = error => {
        log(error);
        void vscode.window.showErrorMessage('HPM助手：' + error.message);
    };
    let terminal;
    let signals;
    let graph;
    let graphClosed;
    let terminalClose = Promise.resolve();

    const terminalCommand = vscode.commands.registerCommand('hpmAssistant.openSerialTerminal', () => {
        if (terminal) {
            terminal.panel.reveal();
            return;
        }
        const panel = vscode.window.createWebviewPanel('hpmAssistant.serialTerminal', 'HPM 串口终端',
            vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [resource(context, 'serial')] });
        const current = new TerminalPanel(context, panel, terminalClose);
        terminal = current;
        panel.iconPath = resource(context, 'activity.svg');
        panel.onDidDispose(() => {
            if (terminal === current) terminal = undefined;
            terminalClose = current.dispose().catch(log);
        });
        try {
            current.attach();
        } catch (error) {
            panel.dispose();
            report(error);
        }
    });

    function openSignals(live = false) {
        const existing = live ? graph : signals;
        if (existing) {
            existing.panel.reveal();
            existing.dock.refreshLanguage();
            return;
        }
        const host = {
            panel: undefined, page: 'signals', output, live,
            get language() {
                return context.globalState.get('hpmAssistant.projectTools')?.language === 'en' ? 'en' : 'zh-CN';
            },
            t(text) { return host.language === 'en' ? signalLabels.get(text) ?? text : text; },
            openWorkbench() { return vscode.commands.executeCommand(live ? 'hpmAssistant.openLiveWatch' : 'hpmAssistant.openProjectTools'); },
            stopGraph() { graphClosed?.(); },
        };
        try {
            const { SignalDock } = require('../vendor/signal-dock/src/extension.cjs');
            const dock = new SignalDock(context, host);
            const panel = vscode.window.createWebviewPanel(live ? 'hpmAssistant.liveGraph' : 'hpmAssistant.signals',
                live ? 'HPM 变量波形' : 'HPM 实时波形',
                vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
            host.panel = panel;
            const current = { dock, panel };
            if (live) graph = current;
            else signals = current;
            panel.iconPath = resource(context, 'activity.svg');
            const messages = panel.webview.onDidReceiveMessage(message => {
                if (message?.type === 'signalMessage') dock.receive(message.payload);
            });
            const visibility = panel.onDidChangeViewState(() => dock.updateVisibility());
            panel.onDidDispose(() => {
                messages.dispose();
                visibility.dispose();
                if (signals === current) signals = undefined;
                if (graph === current) {
                    graph = undefined;
                    graphClosed?.();
                }
                void dock.dispose().catch(log);
            });
            dock.attach(panel.webview, randomUUID());
        } catch (error) {
            host.panel?.dispose();
            const failure = error.code === 'ENOENT'
                ? new Error('缺少实时波形资源，开发环境请先运行 npm run build:signals。', { cause: error }) : error;
            if (live) throw failure;
            report(failure);
        }
    }
    const signalsCommand = vscode.commands.registerCommand('hpmAssistant.openSignals', () => openSignals());

    context.subscriptions.push(terminalCommand, signalsCommand, {
        dispose() {
            disposed = true;
            terminal?.panel.dispose();
            signals?.panel.dispose();
            graph?.panel.dispose();
            output.dispose();
        },
    });
    return {
        open: () => openSignals(true),
        sample: values => graph?.dock.pushLive(values),
        stop: () => graph?.dock.stopLive(),
        onStop(callback) { graphClosed = callback; },
    };
}

module.exports = { registerSerialTools };
