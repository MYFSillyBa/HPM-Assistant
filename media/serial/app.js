'use strict';

const vscode = acquireVsCodeApi();
const get = id => document.getElementById(id);
const port = get('port');
const log = get('log');
const status = get('status');
const buttons = Object.fromEntries([...document.querySelectorAll('[data-action]')]
    .map(button => [button.dataset.action, button]));
const form = {
    port, baud: get('baud'), displayMode: get('display-mode'),
    sendMode: get('send-mode'), newline: get('newline'), timestamps: get('timestamps'),
};

function send(action) {
    const settings = Object.fromEntries(Object.entries(form)
        .map(([key, input]) => [key, input.type === 'checkbox' ? input.checked : input.value]));
    vscode.postMessage({ action, settings, text: action === 'send' ? get('payload').value : undefined });
}

function render(data) {
    if (data.ports) {
        const current = [...port.options].map(option => option.value);
        const next = ['', ...data.ports.map(item => item.path)];
        if (current.length !== next.length || current.some((path, i) => path !== next[i])) {
            port.replaceChildren(new Option(data.ports.length ? '选择串口' : '未检测到串口', ''),
                ...data.ports.map(item => new Option(item.description && item.description !== item.path
                    ? item.path + ' · ' + item.description : item.path, item.path)));
        }
    }
    for (const [key, input] of Object.entries(form)) {
        if (input === document.activeElement && key !== 'port') continue;
        if (input.type === 'checkbox') input.checked = data.settings[key];
        else input.value = data.settings[key];
    }
    port.disabled = data.busy || data.connected;
    form.baud.disabled = data.busy || data.connected;
    buttons.refresh.disabled = data.busy;
    buttons.open.hidden = data.connected;
    buttons.open.disabled = data.busy || !data.settings.port;
    buttons.close.hidden = !data.connected;
    buttons.close.disabled = data.busy;
    get('send').disabled = data.busy || !data.connected;
    status.textContent = data.message;
    status.dataset.kind = data.kind;
    renderCounts(data.stats);
}

function renderCounts({ rx, tx }) {
    get('counts').textContent = 'RX ' + rx + ' B · TX ' + tx + ' B';
}

for (const [action, button] of Object.entries(buttons)) {
    button.addEventListener('click', () => send(action));
}
for (const input of Object.values(form)) {
    input.addEventListener('change', () => send('options'));
}
get('send-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!get('send').disabled) send('send');
});
window.addEventListener('message', ({ data }) => {
    if (data?.type === 'state') render(data);
    if (data?.type === 'log') {
        const tail = log.scrollHeight - log.clientHeight - log.scrollTop < 12;
        log.textContent = (data.replace ? data.text :
            [log.textContent, data.text].filter(Boolean).join('\n')).slice(-900000);
        if (data.replace || tail) log.scrollTop = log.scrollHeight;
        renderCounts(data.stats);
    }
});
send('ready');
