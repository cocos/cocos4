const { updateCustomPropElements } = require('../utils/prop');
const preview = require('./neural-probe-volume-footer');

const rangeFields = ['boundsCenter', 'boundsSize'];
const rangeLimits = ['minPosition', 'maxPosition'];
const lightingFields = ['indirectIntensity'];
const sections = {
    training: ['modelFile', 'modelAsset', 'trainingQuality', 'maxTrainingPoses', 'editorAutoRetrain', 'autoRetrainOnEdit', 'autoTrain'],
    probes: ['showProbePositions', 'probeCount', 'layoutPositions', 'geometryQuality', 'dynamicIndirectLighting',
             'modelProbeOcclusion', 'surfaceLightingQuality', 'geometryPointShadows'],
    sources: ['sourceRoot', 'lights', 'light', 'lightIndirectScales',
              'useProbeBoundsForLight', 'minLightPosition', 'maxLightPosition'],
    advanced: ['maximumBounces', 'priority', 'trainingLightPath', 'editorPreview', 'showProbeDiagnostics', 'diagnosticReceiver', 'useSurfaceCache', 'bakeSurfaceCacheOnSave',
               'surfaceCacheAsset', 'receiverVisibilityCacheAsset', 'probeVisibilityAsset', 'experimentalProgressiveBounces', 'workerScriptPath'],
};
const keys = Object.keys(sections);
// Older property dumps can still mark the legacy solver and exposure switches visible.
const handled = new Set([
    'uuid', 'enabled', '__scriptAsset', 'matchSceneExposure', 'automaticProbeExposure', 'geometryGuidedIndirect',
    ...rangeFields, ...rangeLimits, ...lightingFields, ...Object.values(sections).flat(),
]);

exports.template = `
<ui-label class="probe-experimental" value="i18n:ENGINE.components.neuralProbeVolume.experimental"></ui-label>
<ui-section expand cache-expand="probe-volume-range">
    <ui-label slot="header" value="i18n:ENGINE.components.probeVolume.range"></ui-label>
    <div class="probe-range"></div>
    <ui-label class="probe-range-hint" value="i18n:ENGINE.components.geometryProbeVolume.rangeHint" hidden></ui-label>
</ui-section>
<div class="probe-lighting"></div>
${preview.template}
${keys.map((key) => `
<ui-section class="probe-${key}" cache-expand="probe-volume-options-${key}">
    <ui-label slot="header" value="i18n:ENGINE.components.probeVolume.${key}"></ui-label>
    <div class="fields"></div>
</ui-section>`).join('')}
`;

exports.style = `
${preview.style}
.probe-experimental { margin-bottom: 4px; color: var(--color-warn-fill); }
.probe-range-hint { margin-top: 4px; white-space: normal; }
ui-section { margin-top: 6px; }
ui-section[hidden] { display: none; }
`;

exports.$ = {
    ...preview.$,
    experimental: '.probe-experimental',
    range: '.probe-range',
    rangeHint: '.probe-range-hint',
    lighting: '.probe-lighting',
    ...Object.fromEntries(keys.map((key) => [key, `.probe-${key} .fields`])),
};

function renderFields(container, values, names) {
    // Use Creator's original property dumps so mode-dependent visibility, undo and multi-edit keep working.
    const visible = names.filter((name) => values[name]?.visible && (name !== 'modelAsset' || !values.modelFile?.visible));
    const value = Object.fromEntries(visible.map((name) => [name, values[name]]));
    updateCustomPropElements(container, [], { value }, (element, prop) => element.render(prop.dump));
    return visible.length;
}

exports.ready = preview.ready;
exports.close = preview.close;
exports.update = function(dump) {
    const values = dump?.value || {};
    const geometry = dump?.type === 'cc.GeometryProbeVolume';
    this.$.experimental.hidden = geometry;
    this.$.rangeHint.hidden = !geometry;
    // The endpoints remain the serialized representation and the fallback for older engines.
    renderFields(this.$.range, values, rangeFields.every((name) => values[name]?.visible) ? rangeFields : rangeLimits);
    renderFields(this.$.lighting, values, lightingFields);
    const extra = Object.keys(values).filter((name) => !handled.has(name));
    for (const key of keys) {
        const container = this.$[key];
        const names = key === 'advanced' ? sections[key].concat(extra) : sections[key];
        container.parentElement.hidden = !renderFields(container, values, names);
    }
    preview.update.call(this, dump);
};
