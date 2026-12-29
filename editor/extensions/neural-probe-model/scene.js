'use strict';

const { join } = require('path');
const { webcrypto } = require('crypto');

module.paths.push(join(Editor.App.path, 'node_modules'));
const { director, JsonAsset } = require('cc');

function point(vector) {
    return [vector.x, vector.y, vector.z];
}

function findVolume(scene, componentUuid, nodeUuid) {
    return scene.getComponentsInChildren('cc.NeuralProbeVolume')
        .find((candidate) => candidate.uuid === componentUuid && candidate.isValid
            && (nodeUuid === undefined || candidate.node.uuid === nodeUuid));
}

exports.methods = {
    inspectVolume({ sceneUuid, nodeUuid, componentUuid }) {
        const scene = director.getScene();
        if (!scene || scene.uuid !== sceneUuid) { return null; }

        const volume = findVolume(scene, componentUuid, nodeUuid);
        if (!volume) { return null; }

        const { min, max } = volume.getWorldBounds();
        const bound = 'modelFile' in volume ? volume.modelFile : volume.modelAsset;
        return {
            index: volume.node.components.indexOf(volume),
            supportsBinary: 'modelFile' in volume,
            boundUuid: bound?.uuid || null,
            boundType: bound && (bound instanceof JsonAsset ? 'cc.JsonAsset' : 'cc.BufferAsset'),
            bounds: { min: point(min), max: point(max) },
            lightDomain: volume.getLightDomain(),
            probeCount: volume.probeCount,
            maximumBounces: volume.maximumBounces ?? 3,
        };
    },

    async inspectSourceKeys({ sceneUuid, nodeUuid, componentUuid, kinds }) {
        const scene = director.getScene();
        if (!scene || scene.uuid !== sceneUuid) { return null; }

        const volume = findVolume(scene, componentUuid, nodeUuid);
        return volume?.getTrainingSourceKeys?.(kinds, webcrypto?.subtle) ?? null;
    },

    async inspectModelStatus({ componentUuid }) {
        const scene = director.getScene();
        const volume = scene && findVolume(scene, componentUuid);
        if (!volume) { return 'none'; }
        return volume.checkModelAssetInEditor?.(webcrypto?.subtle) ?? 'unavailable';
    },
};
