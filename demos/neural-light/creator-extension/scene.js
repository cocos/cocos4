'use strict';

const { join } = require('path');

module.paths.push(join(Editor.App.path, 'node_modules'));
const { director } = require('cc');

function point(vector) {
    return [vector.x, vector.y, vector.z];
}

exports.methods = {
    inspectVolume({ sceneUuid, nodeUuid, componentUuid, modelUuid }) {
        const scene = director.getScene();
        if (!scene || scene.uuid !== sceneUuid) return null;

        const volumes = scene.getComponentsInChildren('cc.NeuralProbeVolume');
        const volume = volumes.find((candidate) => candidate.uuid === componentUuid && candidate.node.uuid === nodeUuid);
        if (!volume || !volume.isValid) return null;

        const { min, max } = volume.getWorldBounds();
        return {
            index: volume.node.components.indexOf(volume),
            boundUuid: volume.modelAsset?.uuid || null,
            bounds: { min: point(min), max: point(max) },
            lightDomain: volume.getLightDomain(),
            probeCount: volume.probeCount,
            shared: !!modelUuid && volumes.some((candidate) => candidate !== volume && candidate.modelAsset?.uuid === modelUuid),
        };
    },
};
