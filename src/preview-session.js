'use strict';

function createPreviewSession({ prepare, show, write }) {
    let active;
    let finishing = false;

    async function begin(project) {
        if (active) throw new Error('请先完成当前的 HPM助手 预览。');
        const preview = {};
        active = preview;
        try {
            preview.configuration = await prepare(project);
            const { previous, configured } = preview.configuration;
            if (configured === previous) {
                active = undefined;
                return undefined;
            }
            preview.dispose = await show(preview.configuration);
            return preview;
        } catch (error) {
            active = undefined;
            throw error;
        }
    }

    async function finish(preview, cancel) {
        if (!preview || preview !== active || finishing) {
            throw new Error('当前预览已结束，请重新预览。');
        }
        finishing = true;
        try {
            if (!cancel) await write(preview.configuration);
        } finally {
            active = undefined;
            finishing = false;
            await preview.dispose(cancel);
        }
    }

    return {
        begin,
        apply: preview => finish(preview, false),
        cancel: preview => finish(preview, true),
    };
}

module.exports = { createPreviewSession };
