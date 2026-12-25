// Match the exact hierarchy of the original Builtin and Box2D v2 components.
import { Eventify } from '../../core';
import { Component } from '../../scene-graph';

export const Box2D3ColliderBase = Eventify(Component);
export { Component as Box2D3BodyBase, Component as Box2D3JointBase };
