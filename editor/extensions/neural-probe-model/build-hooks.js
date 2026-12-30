'use strict';

const prefix = '[neural-probe-build]';
const warningLimit = 16;

exports.throwError = false;

exports.onBeforeBuild = async function onBeforeBuild(options) {
    try {
        const modules = options?.includeModules;
        if (Array.isArray(modules) && modules.length
            && !['neural-probes', 'neural-probe-inference-only', 'neural-probe-training'].some(id => modules.includes(id))) { return; }
        const { runNeuralProbeBuildPreflight } = require('./build-preflight');
        const request = (...args) => Editor.Message.request(...args);
        const getAsset = (identity) => request('asset-db', 'query-asset-info', identity);
        const report = await runNeuralProbeBuildPreflight({
            async getEnginePath() {
                const info = await request('engine', 'query-info');
                return info?.path;
            },
            async getScenes(limit) {
                const scenes = options?.scenes;
                if (!Array.isArray(scenes) || !scenes.length) {
                    return request('asset-db', 'query-assets', { ccType: 'cc.SceneAsset' }, ['file', 'url', 'uuid']);
                }
                return Promise.all(scenes.slice(0, limit + 1).map(async (scene) => {
                    const asset = await getAsset(scene.uuid ?? scene.url);
                    return asset ?? scene;
                }));
            },
            resolveModelAsset: getAsset,
        });
        for (const warning of report.warnings.slice(0, warningLimit)) {
            const location = [warning.scene, warning.node].filter(Boolean).join(' / ');
            console.warn(`${prefix} ${warning.code}${location ? ` (${location})` : ''} ${warning.message}`);
        }
        if (report.warnings.length > warningLimit) {
            console.warn(`${prefix} ${report.warnings.length - warningLimit} additional preflight warnings omitted.`);
        }
        if (report.checkedVolumes > 0) {
            console.info(`${prefix} Checked ${report.checkedVolumes} saved volumes. Source fingerprints not verified: ${report.unverifiedFingerprints}. Bounds not verified: ${report.unverifiedBounds ?? 0}.`);
        }
    } catch (error) {
        console.warn(`${prefix} preflight-unavailable ${error?.message ?? String(error)}`);
    }
};
