import { Quat, Vec3 } from '../../core';
import { Node } from '../../scene-graph';

const _euler = new Vec3();
const _quat = new Quat();

// Positive rotation in the Box2D plane corresponds to negative yaw around Y.
export function readYaw (node: Node): number {
    node.getWorldRotation(_quat);
    if (_quat.x === 0 && _quat.z === 0) {
        return Math.atan2(-2 * _quat.y * _quat.w, 1 - 2 * _quat.y * _quat.y);
    }
    Quat.toEuler(_euler, _quat);
    return -_euler.y * (Math.PI / 180);
}

export function writeYaw (node: Node, c: number, s: number, local: boolean): void {
    // Choose the larger half-angle component to avoid division by zero near 180 degrees.
    if (c >= 0) {
        const w = Math.sqrt((1 + c) * 0.5);
        _quat.set(0, -s / (2 * w), 0, w);
    } else {
        const y = (s < 0 ? 1 : -1) * Math.sqrt((1 - c) * 0.5);
        _quat.set(0, y, 0, -s / (2 * y));
    }
    if (local) node.setRotation(_quat);
    else node.setWorldRotation(_quat);
}
