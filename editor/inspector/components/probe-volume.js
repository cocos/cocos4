const { updateCustomPropElements } = require('../utils/prop');
const preview = require('./neural-probe-volume-footer');

const rangeFields = ['boundsCenter', 'boundsSize'];
const rangeLimits = ['minPosition', 'maxPosition'];
const lightingFields = ['lights', 'indirectIntensity'];
const surfaceCacheFields = ['useSurfaceCache', 'surfaceCacheAsset'];
const internalFields = ['uuid', 'enabled', '__scriptAsset'];

exports.template = `
<ui-label class="probe-experimental" value="i18n:ENGINE.components.neuralProbeVolume.experimental"></ui-label>
<ui-section expand cache-expand="probe-volume-range">
    <ui-label slot="header" value="i18n:ENGINE.components.probeVolume.range"></ui-label>
    <div class="probe-range"></div>
    <ui-label class="probe-range-hint" value="i18n:ENGINE.components.geometryProbeVolume.rangeHint" hidden></ui-label>
</ui-section>
<div class="probe-lighting"></div>
<div class="probe-model"></div>
${preview.template}
<ui-section cache-expand="probe-volume-advanced">
    <ui-label slot="header" value="i18n:ENGINE.components.probeVolume.advanced"></ui-label>
    <div class="probe-advanced"></div>
</ui-section>
`;

exports.style = `
${preview.style}
.probe-experimental { margin-bottom: 4px; color: var(--color-warn-fill); }
.probe-range-hint { margin-top: 4px; }
ui-section { margin-top: 6px; }
`;

exports.$ = {
    ...preview.$,
    experimental: '.probe-experimental',
    range: '.probe-range',
    rangeHint: '.probe-range-hint',
    lighting: '.probe-lighting',
    model: '.probe-model',
    advanced: '.probe-advanced',
};

function renderFields(container, values, names) {
    const value = Object.fromEntries(names.filter((name) => values[name]).map((name) => [name, values[name]]));
    updateCustomPropElements(container, [], { value }, (element, prop) => element.render(prop.dump));
}

exports.ready = preview.ready;
exports.close = preview.close;
exports.update = function(dump) {
    const values = dump?.value || {};
    const geometry = dump?.type === 'cc.GeometryProbeVolume';
    const mainRangeFields = [...(rangeFields.every((name) => values[name]?.visible) ? rangeFields : rangeLimits), 'showProbePositions'];
    const primaryLightingFields = geometry ? [...lightingFields, 'geometryQuality'] : lightingFields;
    const primaryModelFields = geometry ? surfaceCacheFields : ['modelAsset', ...surfaceCacheFields, 'bakeSurfaceCacheOnSave'];
    const primary = new Set([...internalFields, ...mainRangeFields, ...primaryLightingFields, ...primaryModelFields]);
    this.$.experimental.hidden = geometry;
    this.$.rangeHint.hidden = !geometry;
    renderFields(this.$.range, values, mainRangeFields);
    renderFields(this.$.lighting, values, primaryLightingFields);
    renderFields(this.$.model, values, primaryModelFields);
    renderFields(this.$.advanced, values, Object.keys(values).filter((name) => !primary.has(name)));
    preview.update.call(this, dump);
};
