import { Vec3 } from '../../cocos/core';
import { GeometryProbeVolume } from '../../cocos/gi/light-probe/geometry-probe-volume';
import { NeuralProbeVolume } from '../../cocos/gi/light-probe/neural-probe-volume';
import { createRuntimeProbeData } from '../../cocos/gi/light-probe/runtime-probe-field';
import { Node } from '../../cocos/scene-graph/node';
import { Scene } from '../../cocos/scene-graph/scene';

const center = new Vec3(1, 1, 1);
const positions = [new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)];
const coefficients = new Float32Array(positions.length * 27).fill(1);

function fixture () {
    const scene = new Scene('Fields');
    scene._load();
    const node = new Node('Volume');
    scene.addChild(node);
    const neural = node.addComponent(NeuralProbeVolume);
    const geometry = node.addComponent(GeometryProbeVolume);
    neural.probeCount = positions.length;
    const publish = (): void => {
        neural.applyPositions(positions, coefficients);
        geometry.setGeometryField(createRuntimeProbeData(positions, coefficients), { min: [-5, -5, -5], max: [5, 5, 5] });
    };
    return { scene, node, neural, geometry, publish, info: scene.globals.lightProbeInfo };
}

test('overlapping fields follow runtime priority changes without invalidating pending visibility or SH', () => {
    const { scene, neural, geometry, publish, info } = fixture();
    const register = jest.spyOn(info, 'setNeuralProbeField');
    try {
        neural.priority = 1;
        geometry.priority = 2;
        publish();
        const tick = (): void => {
            neural['update']();
            geometry['update']();
        };
        tick();
        expect(info.findNeuralProbeField(center)?.owner).toBe(geometry);
        expect(register).toHaveBeenCalledTimes(2);
        const first = register.mock.calls[0][0];
        const revision = first.data.revision;
        neural.priority = 3;
        tick();
        expect(info.findNeuralProbeField(center)).toBe(first);
        expect(first.priority).toBe(3);
        expect(first.data.revision).toBe(revision);
        expect(neural.runtimeProbeData).toBe(first.data);
        geometry.priority = 4;
        tick();
        tick();
        expect(info.findNeuralProbeField(center)?.owner).toBe(geometry);
        expect(register).toHaveBeenCalledTimes(4);
        geometry['onDisable']();
        expect(info.findNeuralProbeField(center)).toBe(first);
        neural['onDisable']();
        expect(info.hasRuntimeProbeVolumes).toBe(false);
    } finally {
        register.mockRestore();
        scene.destroy();
    }
});

test('replacing fields across scenes releases both previous registrations and preserves live light bindings', () => {
    const { scene, node, neural, geometry, publish, info } = fixture();
    const next = new Scene('Next');
    next._load();
    try {
        publish();
        const previous = neural.runtimeProbeData;
        next.addChild(node);
        neural.useSharedReceiverSH = true;
        geometry.useSharedReceiverSH = true;
        publish();
        const current = next.globals.lightProbeInfo;
        expect(info.hasRuntimeProbeVolumes).toBe(false);
        expect(current.hasRuntimeProbeVolumes).toBe(true);
        expect(neural.runtimeProbeData).not.toBe(previous);
        expect(neural.runtimeProbeData?.useSharedReceiverSH).toBe(true);
        expect(geometry.runtimeProbeData?.useSharedReceiverSH).toBe(true);
        const lamp = {};
        expect(current.usesRuntimeProbeLight(lamp)).toBe(true);
        neural.lights = [null];
        geometry.lights = [null];
        expect(current.usesRuntimeProbeLight(lamp)).toBe(false);
        scene.addChild(node);
        neural['update']();
        geometry['update']();
        expect(current.hasRuntimeProbeVolumes).toBe(false);
        expect(info.hasRuntimeProbeVolumes).toBe(false);
        expect(neural.runtimeProbeData).toBeNull();
        expect(geometry.runtimeProbeData).toBeNull();
    } finally {
        next.destroy();
        scene.destroy();
    }
});

test('a rejected native registration leaves the previous selection intact and allows retry', () => {
    const { scene, neural, geometry, publish, info } = fixture();
    const register = jest.spyOn(info, 'setNeuralProbeField');
    const reject = (): never => { throw new Error('registration failed'); };
    try {
        geometry.priority = 1;
        publish();
        const previous = neural.runtimeProbeData;
        register.mockImplementationOnce(reject);
        expect(() => neural.applyPositions(positions, coefficients)).toThrow('registration failed');
        expect(neural.runtimeProbeData).toBe(previous);
        neural.priority = 2;
        register.mockImplementationOnce(reject);
        expect(() => neural['update']()).toThrow('registration failed');
        expect(info.findNeuralProbeField(center)?.owner).toBe(geometry);
        neural['update']();
        expect(info.findNeuralProbeField(center)?.data).toBe(previous);
    } finally {
        register.mockRestore();
        scene.destroy();
    }
});
