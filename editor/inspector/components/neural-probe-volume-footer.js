const { getMessageProtocolScene, setDisabled, setHidden } = require('../utils/prop');

const changes = ['scene:change-node', 'asset-db:asset-change'];
const labels = {
    current: 'current',
    preview: 'preview',
    autoRetrainPreview: 'autoRetrainPreview',
    stale: 'stale',
    unverified: 'unverified',
    unavailable: 'unavailable',
};

exports.template = `
<ui-button class="editor-preview" tooltip="i18n:ENGINE.components.neuralProbeVolume.editorPreviewTip" hidden></ui-button>
<div class="model-status" role="status" hidden></div>
`;
exports.style = `
.editor-preview { width: 100%; margin-top: 6px; }
.model-status { margin-top: 6px; white-space: normal; }
`;
exports.$ = { preview: '.editor-preview', status: '.model-status' };

function isPreviewEnabled(dump) {
    return dump?.values ? dump.values.some((value) => value === 1) : dump?.value === 1;
}

function updatePreviewButton(panel, dump) {
    const button = panel.$.preview;
    button.dump = dump;
    setHidden(!dump || dump.visible === false, button);
    setDisabled(!dump || dump.readonly === true, button);
    const enabled = isPreviewEnabled(dump);
    const key = enabled ? 'stopEditorPreview' : 'startEditorPreview';
    button.textContent = Editor.I18n.t(`ENGINE.components.neuralProbeVolume.${key}`);
    button.setAttribute('aria-pressed', String(enabled));
}

function showStatus(panel, status) {
    const label = labels[status];
    panel.$.status.hidden = !label;
    panel.$.status.textContent = label ? Editor.I18n.t(`ENGINE.components.neuralProbeVolume.${label}`) : '';
}

async function checkStatus(panel) {
    if (panel.modelCheckRunning || isPreviewEnabled(panel.$.preview.dump)) return;
    const uuid = panel.modelComponentUuid;
    if (!uuid) {
        showStatus(panel, 'none');
        return;
    }
    const revision = panel.modelRevision;
    panel.modelCheckRunning = true;
    try {
        const status = await Editor.Message.request(getMessageProtocolScene(panel.$this), 'execute-scene-script', {
            name: 'neural-probe-model',
            method: 'inspectModelStatus',
            args: [{ componentUuid: uuid }],
        });
        if (revision === panel.modelRevision) showStatus(panel, status);
    } catch {
        if (revision === panel.modelRevision) showStatus(panel, 'unavailable');
    } finally {
        panel.modelCheckRunning = false;
        if (panel.modelComponentUuid && revision !== panel.modelRevision && !panel.modelCheckTimer) checkStatus(panel);
    }
}

function scheduleCheck(panel) {
    ++panel.modelRevision;
    clearTimeout(panel.modelCheckTimer);
    panel.modelCheckTimer = null;
    if (isPreviewEnabled(panel.$.preview.dump)) {
        showStatus(panel, panel.editorAutoRetrain ? 'autoRetrainPreview' : 'preview');
        return;
    }
    panel.modelCheckTimer = setTimeout(() => {
        panel.modelCheckTimer = null;
        checkStatus(panel);
    }, 400);
}

exports.ready = function() {
    this.modelRevision = 0;
    this.onEditorPreviewConfirm = () => {
        const button = this.$.preview;
        const dump = button.dump;
        if (!dump || dump.readonly || dump.visible === false) return;
        const value = isPreviewEnabled(dump) ? 0 : 1;
        dump.value = value;
        if (dump.values) dump.values.fill(value);
        // Use the ordinary numeric property edit path so that the toggle is undoable and serialized.
        button.dispatch('change-dump');
        button.dispatch('confirm-dump');
        updatePreviewButton(this, dump);
        if (value === 1) scheduleCheck(this);
        else showStatus(this, 'none');
    };
    this.$.preview.addEventListener('confirm', this.onEditorPreviewConfirm);
    this.onModelSourceChange = () => scheduleCheck(this);
    for (const event of changes) Editor.Message.addBroadcastListener(event, this.onModelSourceChange);
};

exports.update = function(dump) {
    updatePreviewButton(this, dump?.value?.editorPreview);
    const autoRetrain = dump?.value?.editorAutoRetrain;
    this.editorAutoRetrain = autoRetrain?.values ? autoRetrain.values.some(Boolean) : autoRetrain?.value === true;
    const uuid = dump?.value?.uuid;
    const selected = uuid?.values ? (uuid.values.length === 1 ? uuid.values[0] : null) : uuid?.value;
    if (this.modelComponentUuid !== selected) showStatus(this, 'none');
    this.modelComponentUuid = selected;
    scheduleCheck(this);
};

exports.close = function() {
    ++this.modelRevision;
    this.modelComponentUuid = null;
    clearTimeout(this.modelCheckTimer);
    this.$.preview.removeEventListener('confirm', this.onEditorPreviewConfirm);
    for (const event of changes) Editor.Message.removeBroadcastListener(event, this.onModelSourceChange);
};
