'use strict';

const vscode = acquireVsCodeApi();
const get = id => document.getElementById(id);
const settings = [...document.querySelectorAll('[data-setting]')];
const tools = [...document.querySelectorAll('[data-tool]')];
const buttons = [...document.querySelectorAll('[data-action]')];
const tabs = [...document.querySelectorAll('[role="tab"][data-page]')];
const translation = [...document.querySelectorAll('[data-en]')]
    .map(element => ({ element, zh: element.textContent, en: element.dataset.en }));
const pathFields = ['sdkRoot', 'boardRoot', 'appRoot', 'outputParent', 'linker', 'socConfig', 'boardConfig'];
const buildActions = ['generate', 'compile', 'openOutput', 'terminal', 'segger', 'iar', 'localize', 'unlocalize'];
const log = get('log');
let language = 'zh';
let lastState;
let changingTools = false;
let activePage;

function send(action, field) {
    const form = { language };
    for (const input of settings) form[input.id] = input.type === 'checkbox' ? input.checked : input.value;
    if (action === 'environment') {
        form.overrides = Object.fromEntries(tools.map(input => [input.dataset.tool, input.value]));
        changingTools = false;
    }
    vscode.postMessage({ action, field, form });
}

function options(input, items, selected) {
    const existing = [...input.options];
    if (existing.length !== items.length ||
        items.some((item, index) => existing[index].value !== item.value || existing[index].text !== item.label)) {
        input.replaceChildren(...items.map(item => {
            const option = new Option(item.label, item.value);
            option.title = item.value;
            return option;
        }));
    }
    input.value = selected ?? '';
}

function setLog(value) {
    const bottom = log.scrollHeight - log.clientHeight - log.scrollTop < 12;
    const firstEntry = !log.textContent && Boolean(value);
    log.textContent = value.slice(-1_000_000);
    const details = get('run-result');
    if (firstEntry || !value) details.open = firstEntry;
    if (bottom) log.scrollTop = log.scrollHeight;
}

function showPage(page, focus) {
    if (!tabs.some(tab => tab.dataset.page === page)) return;
    for (const tab of tabs) {
        const selected = tab.dataset.page === page;
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
        get(tab.getAttribute('aria-controls')).hidden = !selected;
    }
    if (focus) {
        requestAnimationFrame(() => {
            if (activePage === page) get(focus)?.scrollIntoView({ block: 'start' });
        });
    } else if (activePage && activePage !== page) {
        window.scrollTo(0, 0);
    }
    activePage = page;
}

function navigate(page) {
    showPage(page);
    send('navigate', page);
}

function renderWorkbench(state) {
    get('workspace-title').textContent = state.title;
    get('workspace-path').textContent = state.workspacePath ?? '';
    get('workspace-path').title = state.workspacePath ?? '';
    get('workbench-board').textContent = state.boardName ?? '—';
    const profile = state.form.profile;
    get('workbench-profile').textContent = profile
        ? state.form.buildType + ' · ' + profile[0].toUpperCase() + profile.slice(1) : '—';
    const firmware = get('workbench-elf');
    if (state.firmware.length === 1) {
        firmware.textContent = state.firmware[0];
    } else if (state.firmware.length > 1) {
        firmware.textContent = language === 'en' ? state.firmware.length + ' files · select when used'
            : state.firmware.length + ' 个文件，操作时选择';
    } else if (state.checkingFirmware) {
        firmware.textContent = language === 'en' ? 'Checking…' : '检测中…';
    } else {
        firmware.textContent = language === 'en' ? 'No ELF found' : '尚无可用 ELF';
    }
    firmware.title = state.firmware.join('\n');
    get('source-path').textContent = state.sourcePath ?? (state.canPreviewSources
        ? (language === 'en' ? 'Select a workspace project when previewing' : '预览时选择工作区工程')
        : (language === 'en' ? 'Open an HPM workspace with app/src' : '请打开包含 app/src 的 HPM 工程'));
    showPage(state.page, state.focus);
}

function renderFeedback(state) {
    const status = get('status');
    status.dataset.kind = state.statusKind ?? 'neutral';
    status.textContent = state.status;
    const label = get('hardware-hint');
    if (state.server) {
        label.textContent = 'GDB Server · 127.0.0.1:' + state.server;
    } else if (state.flash) {
        label.textContent = language === 'en'
            ? 'Flash uses the existing ELF. Debug uses the firmware already programmed on the board.'
            : '烧录使用已有 ELF。Flash 调试使用板上已烧录的固件。';
    } else {
        label.textContent = language === 'en' ? 'Select a Flash image type to program Flash. RAM debugging loads the ELF into RAM.'
            : '选择 Flash 固件类型后可烧录。RAM 调试会把 ELF 下载到 RAM。';
    }
}

function render(state) {
    if (lastState?.form.sdkRoot !== state.form.sdkRoot) changingTools = false;
    lastState = state;
    const form = state.form;
    language = form.language ?? 'zh';
    document.documentElement.lang = language === 'en' ? 'en' : 'zh-CN';
    for (const { element, zh, en } of translation) element.textContent = language === 'en' ? en : zh;
    get('language').textContent = language === 'en' ? '中文' : 'English';
    get('language').disabled = state.busy;
    renderWorkbench(state);
    for (const key of pathFields) {
        const element = get(key);
        const value = form[key] ?? '';
        if (element.tagName === 'INPUT') {
            if (element.readOnly || element !== document.activeElement) element.value = value;
        }
        else {
            element.textContent = value;
            element.hidden = !value;
        }
    }
    options(get('board'), state.boards, form.board);
    options(get('app'), state.apps, form.app);
    for (const [id, items] of [['buildType', state.types], ['profile', state.profiles]]) {
        options(get(id), items.map(value => ({ value, label: value })), form[id]);
    }
    for (const key of ['folder', 'transport', 'speed', 'serial', 'port']) {
        const input = get(key);
        if (input !== document.activeElement) input.value = form[key] ?? '';
    }
    get('showSecondary').checked = Boolean(form.showSecondary);
    if (!changingTools) {
        for (const input of tools) {
            const value = form.overrides[input.dataset.tool] ?? '';
            if (input.tagName === 'SELECT') {
                options(input, [{ value: '', label: language === 'en' ? 'Automatic' : '自动' },
                    ...state.variants.map(variant => ({ value: variant, label: variant }))], value);
            } else {
                input.value = value;
            }
        }
    }
    get('output').value = state.output;
    get('problem').textContent = state.problem;
    get('problem').hidden = !state.problem;
    get('settings').disabled = state.busy;

    for (const button of buttons) {
        const action = button.dataset.action;
        if (buildActions.includes(action)) button.disabled = !state.canBuild;
        if (action === 'refresh') button.disabled = state.busy;
        if (action === 'clearLog') button.disabled = state.busy;
        if (action === 'previewSources') button.disabled = !state.canPreviewSources;
        if (action === 'chooseSourceProject') button.hidden = !state.hasOtherSourceProjects;
        if (action === 'environment') button.disabled = !form.sdkRoot;
        if (action === 'clearPath') button.disabled = !form[button.dataset.field];
        if (action === 'sdkDoc') button.disabled = !state.hasDocs.sdk;
        if (action === 'boardDoc') button.disabled = !state.hasDocs.board;
        if (action === 'appDoc') button.disabled = !state.hasDocs.app;
        if (action === 'flash') {
            button.disabled = !state.canBuild || !state.flash || Boolean(state.server);
            button.title = state.canBuild && !state.flash
                ? (language === 'en' ? 'Select a Flash image type' : '选择 Flash 固件类型后可烧录') : '';
        }
        if (action === 'debug') button.disabled = !state.canBuild || !state.canDebug || Boolean(state.server);
        if (action === 'server') {
            button.hidden = Boolean(state.server);
            button.disabled = !state.boardReady;
        }
        if (action === 'stopServer') button.hidden = !state.server;
    }
    renderFeedback(state);
}

for (const button of buttons) button.addEventListener('click', () => send(button.dataset.action, button.dataset.field));
for (const link of document.querySelectorAll('[data-navigate]')) {
    link.addEventListener('click', () => {
        const page = link.dataset.navigate;
        navigate(page);
        tabs.find(tab => tab.dataset.page === page)?.focus();
    });
}
for (const [index, tab] of tabs.entries()) {
    tab.addEventListener('click', () => navigate(tab.dataset.page));
    tab.addEventListener('keydown', event => {
        let next;
        if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
        if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
        if (event.key === 'Home') next = 0;
        if (event.key === 'End') next = tabs.length - 1;
        if (next === undefined) return;
        event.preventDefault();
        navigate(tabs[next].dataset.page);
        tabs[next].focus();
    });
}
for (const input of settings) input.addEventListener('change', () => send('form'));
for (const input of tools) input.addEventListener('input', () => { changingTools = true; });
get('language').addEventListener('click', () => {
    language = language === 'zh' ? 'en' : 'zh';
    send('form');
});
get('form').addEventListener('submit', event => event.preventDefault());
window.addEventListener('message', ({ data }) => {
    if (data?.type === 'state') render(data);
    if (data?.type === 'log') setLog(log.textContent + data.chunk);
    if (data?.type === 'replaceLog') setLog(data.chunk);
});
send('ready');
