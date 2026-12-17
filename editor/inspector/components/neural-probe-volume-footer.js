const { getMessageProtocolScene, setDisabled, setHidden } = require('../utils/prop');

const changes = ['scene:change-node', 'asset-db:asset-change'];
const modelStatuses = new Set(['current', 'stale', 'unverified', 'unavailable', 'none']);

exports.template = `
<div class="probe-actions">
    <ui-button class="editor-preview" hidden></ui-button>
    <ui-button class="probe-action" hidden></ui-button>
    <ui-button class="probe-correction" hidden></ui-button>
</div>
<div class="model-status" role="status" hidden></div>
<div class="correction-status" role="status" hidden></div>
`;
exports.style = `
.probe-actions { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.probe-actions > ui-button { flex: 1 0 auto; max-width: 100%; }
.model-status, .correction-status { margin-top: 6px; white-space: normal; overflow-wrap: anywhere; }
`;
exports.$ = { preview: '.editor-preview', action: '.probe-action', status: '.model-status',
    correction: '.probe-correction', correctionStatus: '.correction-status' };

function translate(panel, key) {
    const component = panel.isGeometry ? 'geometryProbeVolume' : 'neuralProbeVolume';
    return Editor.I18n.t(`ENGINE.components.${component}.${key}`);
}

function requestComponent(panel, uuid, name) {
    return Editor.Message.request(getMessageProtocolScene(panel.$this), 'execute-component-method', {
        uuid, name, args: [],
    });
}

function isPreviewEnabled(dump) {
    return dump?.values ? dump.values.some((value) => value === 1) : dump?.value === 1;
}

function updatePreviewButton(panel, dump) {
    const button = panel.$.preview;
    button.dump = dump;
    setHidden(!dump || dump.visible === false, button);
    setDisabled(!dump || dump.readonly === true, button);
    const enabled = isPreviewEnabled(dump);
    button.textContent = translate(panel, enabled ? 'stopEditorPreview' : 'startEditorPreview');
    button.setAttribute('tooltip', translate(panel, 'editorPreviewTip'));
    button.setAttribute('aria-pressed', String(enabled));
}

function updateActionButton(panel) {
    const button = panel.$.action;
    if (!button) return;
    button.textContent = translate(panel, 'action');
    button.setAttribute('tooltip', translate(panel, 'actionTip'));
    const dump = panel.layoutDump;
    setHidden(panel.isGeometry && (!dump || dump.visible === false), button);
    setDisabled(!panel.modelComponentUuid || !!panel.actionPending || !!panel.correctionPending || panel.$.preview.dump?.readonly === true
        || (panel.isGeometry && dump?.readonly === true), button);
}

function updateCorrectionButton(panel) {
    const button = panel.$.correction;
    if (!button) return;
    setHidden(panel.isGeometry, button);
    setDisabled(!panel.modelComponentUuid || !panel.modelAssetUuid || !!panel.correctionPending || !!panel.actionPending
        || panel.$.preview.dump?.readonly === true, button);
    if (!panel.isGeometry) {
        button.textContent = translate(panel, 'correctionBake');
        button.setAttribute('tooltip', translate(panel, 'correctionBakeTip'));
    }
}

function showCorrectionStatus(panel, key, detail) {
    const status = panel.$.correctionStatus;
    if (!status) return;
    status.hidden = !key;
    status.textContent = key ? translate(panel, key) + (detail ? ` (${detail})` : '') : '';
}

function showStatus(panel, key, reason) {
    panel.$.status.hidden = !key;
    panel.$.status.textContent = key ? translate(panel, key) + (reason ? ` (${reason})` : '') : '';
}

function queueCheck(panel, delay) {
    panel.modelCheckTimer = setTimeout(() => {
        panel.modelCheckTimer = null;
        checkStatus(panel);
    }, delay);
}

async function checkStatus(panel) {
    if (panel.modelCheckRunning || panel.actionPending) return;
    const uuid = panel.modelComponentUuid;
    if (!uuid) return;
    const revision = panel.modelRevision;
    const isGeometry = panel.isGeometry;
    const active = isPreviewEnabled(panel.$.preview.dump);
    const method = isGeometry ? 'getPreviewStatus' : active ? 'getModelPreviewStatus' : 'checkModelAssetInEditor';
    panel.modelCheckRunning = true;
    try {
        const status = await requestComponent(panel, uuid, method);
        if (revision !== panel.modelRevision || panel.actionPending) return;
        if (isGeometry) {
            const { phase, reason } = status || {};
            if (phase === 'ready') showStatus(panel, 'ready');
            else if (phase === 'fallback') showStatus(panel, 'unavailable', typeof reason === 'string' ? reason : '');
            else showStatus(panel, 'preparing');
        } else if (active) {
            const { phase, error, pendingSave } = status || {};
            if (pendingSave) showStatus(panel, 'actionComplete');
            else if (typeof error === 'string') showStatus(panel, 'unavailable', error);
            else if (phase === 'ready') showStatus(panel, panel.modelAssetUuid ? 'savedPreview' : 'preview');
            else if (phase && phase !== 'idle') showStatus(panel, 'actionPending');
        } else {
            showStatus(panel, modelStatuses.has(status) ? status : 'unavailable');
        }
    } catch {
        if (revision === panel.modelRevision && !panel.actionPending) showStatus(panel, 'unavailable');
    } finally {
        panel.modelCheckRunning = false;
        if (panel.modelComponentUuid && !panel.modelCheckTimer && !panel.actionPending) {
            if (isPreviewEnabled(panel.$.preview.dump)) queueCheck(panel, panel.isGeometry ? 800 : 1200);
            else if (!panel.isGeometry && revision !== panel.modelRevision) checkStatus(panel);
        }
    }
}

function scheduleCheck(panel) {
    ++panel.modelRevision;
    clearTimeout(panel.modelCheckTimer);
    panel.modelCheckTimer = null;
    if (panel.actionPending) {
        showStatus(panel, 'actionPending');
        return;
    }
    if (!panel.modelComponentUuid) {
        showStatus(panel);
        return;
    }
    if (isPreviewEnabled(panel.$.preview.dump)) {
        if (panel.actionStatus) showStatus(panel, panel.actionStatus);
        else if (!panel.isGeometry) showStatus(panel, panel.editorAutoRetrain ? 'autoRetrainPreview' : 'preview');
        queueCheck(panel, panel.isGeometry ? 100 : 1200);
        return;
    }
    if (panel.actionStatus) showStatus(panel, panel.actionStatus);
    else if (panel.isGeometry) showStatus(panel);
    else queueCheck(panel, 400);
}

function applyLayout(panel, layout) {
    if (!Array.isArray(layout) || !layout.length
        || !layout.every((point) => point && [point.x, point.y, point.z].every(Number.isFinite))) return false;
    const dump = panel.layoutDump;
    if (!dump || dump.readonly === true) return false;
    const button = panel.$.action;
    button.dump = dump;
    const element = dump.elementTypeData;
    dump.value = layout.map(({ x, y, z }) => {
        const point = { x, y, z };
        if (!element) return point;
        const position = element.value;
        const value = typeof position?.x?.value === 'number' ? {
            x: { ...position.x, value: x },
            y: { ...position.y, value: y },
            z: { ...position.z, value: z },
        } : point;
        return { ...element, value };
    });
    if (dump.values) dump.values.fill(dump.value);
    button.dispatch('change-dump');
    button.dispatch('confirm-dump');
    return true;
}

exports.ready = function() {
    this.modelRevision = 0;
    this.onEditorPreviewConfirm = () => {
        const button = this.$.preview;
        const dump = button.dump;
        if (!dump || dump.readonly || dump.visible === false) return;
        this.actionStatus = null;
        const value = isPreviewEnabled(dump) ? 0 : 1;
        dump.value = value;
        if (dump.values) dump.values.fill(value);
        // Use the ordinary numeric property edit path so that the toggle is undoable and serialized.
        button.dispatch('change-dump');
        button.dispatch('confirm-dump');
        updatePreviewButton(this, dump);
        if (value === 1) scheduleCheck(this);
        else {
            ++this.modelRevision;
            clearTimeout(this.modelCheckTimer);
            this.modelCheckTimer = null;
            showStatus(this);
        }
    };
    this.$.preview.addEventListener('confirm', this.onEditorPreviewConfirm);
    this.onActionConfirm = async () => {
        const uuid = this.modelComponentUuid;
        if (!uuid || this.actionPending || this.correctionPending || this.$.preview.dump?.readonly === true) return;
        const isGeometry = this.isGeometry;
        const action = { uuid };
        this.actionPending = action;
        this.actionStatus = null;
        updateActionButton(this);
        updateCorrectionButton(this);
        scheduleCheck(this);
        let success = false;
        try {
            const result = await requestComponent(this, uuid, isGeometry ? 'generateLayout' : 'trainModelInEditor');
            if (this.actionPending === action && this.modelComponentUuid === uuid) {
                success = isGeometry ? applyLayout(this, result) : result === true;
                if (success && !isGeometry && this.$.preview.dump) {
                    // The scene method already enabled preview on the component.
                    this.$.preview.dump.value = 1;
                    updatePreviewButton(this, this.$.preview.dump);
                }
            }
        } catch {
            // Report the failed action in the Inspector.
        } finally {
            if (this.actionPending === action) {
                this.actionPending = null;
                if (this.modelComponentUuid === uuid) this.actionStatus = success ? 'actionComplete' : 'actionFailed';
                updateActionButton(this);
                updateCorrectionButton(this);
                scheduleCheck(this);
            }
        }
    };
    this.$.action?.addEventListener('confirm', this.onActionConfirm);
    this.onCorrectionConfirm = async () => {
        const uuid = this.modelComponentUuid;
        const asset = this.modelAssetUuid;
        if (this.isGeometry || !uuid || !asset || this.correctionPending || this.actionPending || this.$.preview.dump?.readonly === true) return;
        const job = { uuid, asset };
        const current = () => this.correctionPending === job && this.modelComponentUuid === uuid && this.modelAssetUuid === asset;
        this.correctionPending = job;
        updateActionButton(this);
        updateCorrectionButton(this);
        showCorrectionStatus(this, 'correctionPending');
        try {
            const result = await requestComponent(this, uuid, 'bakeAutomaticProbeCorrectionInEditor');
            if (current()) showCorrectionStatus(this, result?.url ? 'correctionComplete' : 'correctionEmpty', result?.url);
        } catch (error) {
            if (current()) showCorrectionStatus(this, 'correctionFailed', error?.message);
        } finally {
            if (this.correctionPending === job) this.correctionPending = null;
            updateActionButton(this);
            updateCorrectionButton(this);
        }
    };
    this.$.correction?.addEventListener('confirm', this.onCorrectionConfirm);
    this.onModelSourceChange = () => scheduleCheck(this);
    for (const event of changes) Editor.Message.addBroadcastListener(event, this.onModelSourceChange);
};

exports.update = function(dump) {
    this.isGeometry = dump?.type === 'cc.GeometryProbeVolume';
    updatePreviewButton(this, dump?.value?.editorPreview);
    const autoRetrain = dump?.value?.editorAutoRetrain;
    this.editorAutoRetrain = autoRetrain?.values ? autoRetrain.values.some(Boolean) : autoRetrain?.value === true;
    const uuid = dump?.value?.uuid;
    const selected = uuid?.values ? (uuid.values.length === 1 ? uuid.values[0] : null) : uuid?.value;
    const assetValue = dump?.value?.modelAsset?.value;
    const assetUuid = typeof assetValue === 'string' ? assetValue : assetValue?.uuid;
    if (this.modelComponentUuid !== selected || this.modelAssetUuid !== assetUuid) {
        this.actionStatus = null;
        showStatus(this);
        showCorrectionStatus(this);
    }
    this.modelComponentUuid = selected;
    this.modelAssetUuid = assetUuid;
    this.layoutDump = dump?.value?.layoutPositions;
    updateActionButton(this);
    updateCorrectionButton(this);
    scheduleCheck(this);
};

exports.close = function() {
    ++this.modelRevision;
    this.modelComponentUuid = null;
    this.actionPending = null;
    this.correctionPending = null;
    clearTimeout(this.modelCheckTimer);
    this.$.preview.removeEventListener('confirm', this.onEditorPreviewConfirm);
    this.$.action?.removeEventListener('confirm', this.onActionConfirm);
    this.$.correction?.removeEventListener('confirm', this.onCorrectionConfirm);
    for (const event of changes) Editor.Message.removeBroadcastListener(event, this.onModelSourceChange);
};
