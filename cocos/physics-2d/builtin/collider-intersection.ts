/*
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do so,
 subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
*/

import { Vec2 } from '../../core';
import type { IColliderIntersection2D, IColliderIntersectionSegment2D } from '../framework/physics-types';
import Intersection2D from './intersection-2d';

const epsilon = 1e-6; // Scene units.

interface CircleBoundary {
    readonly type: 'circle';
    readonly center: Readonly<Vec2>;
    readonly radius: number;
}

interface PolygonBoundary {
    readonly type: 'polygon';
    readonly vertices: readonly Vec2[];
}

export type ColliderBoundary = CircleBoundary | PolygonBoundary;

interface Edge {
    start: Readonly<Vec2>;
    end: Readonly<Vec2>;
    tangent: Vec2;
    length: number;
}

interface IntersectionPoint {
    point: Vec2;
    tangentsA: Vec2[];
    tangentsB: Vec2[];
}

function getEdges (vertices: readonly Vec2[]): Edge[] {
    const edges: Edge[] = [];
    for (let i = 0; i < vertices.length; ++i) {
        const start = vertices[i];
        const end = vertices[(i + 1) % vertices.length];
        const x = end.x - start.x;
        const y = end.y - start.y;
        const length = Math.hypot(x, y);
        if (length > epsilon) edges.push({ start, end, tangent: new Vec2(x / length, y / length), length });
    }
    return edges;
}

function addTangent (tangents: Vec2[], tangent: Vec2 | null): void {
    if (tangent && !tangents.some((value) => Vec2.squaredDistance(value, tangent) <= epsilon * epsilon)) {
        tangents.push(tangent);
    }
}

function addPoint (points: IntersectionPoint[], x: number, y: number, tangentA: Vec2 | null, tangentB: Vec2 | null): Vec2 {
    let hit = points.find(({ point }) => Math.hypot(point.x - x, point.y - y) <= epsilon);
    if (!hit) {
        hit = { point: new Vec2(x, y), tangentsA: [], tangentsB: [] };
        points.push(hit);
    }
    addTangent(hit.tangentsA, tangentA);
    addTangent(hit.tangentsB, tangentB);
    return hit.point;
}

function project (edge: Edge, point: Readonly<Vec2>): number {
    return (point.x - edge.start.x) * edge.tangent.x + (point.y - edge.start.y) * edge.tangent.y;
}

function side (edge: Edge, point: Readonly<Vec2>): number {
    return edge.tangent.x * (point.y - edge.start.y) - edge.tangent.y * (point.x - edge.start.x);
}

function onEdge (edge: Edge, offset: number): boolean {
    return offset >= -epsilon && offset <= edge.length + epsilon;
}

function addEdgePoint (points: IntersectionPoint[], edge: Edge, offset: number, tangentB: Vec2): Vec2 {
    const t = Math.max(0, Math.min(edge.length, offset));
    return addPoint(points, edge.start.x + t * edge.tangent.x, edge.start.y + t * edge.tangent.y, edge.tangent, tangentB);
}

function intersectEdges (a: Edge, b: Edge, points: IntersectionPoint[], segments: IColliderIntersectionSegment2D[]): void {
    const cross = Vec2.cross(a.tangent, b.tangent);
    const sideOfB = side(a, b.start);
    // Translated vertices can lose precision when subtracting endpoints. Test distances
    // in scene units before dividing by the cross product of nearly parallel tangents.
    const sideOfA = side(b, a.start);
    if (Math.abs(sideOfB) > epsilon || Math.abs(sideOfA) > epsilon
        || Math.abs(side(a, b.end)) > epsilon || Math.abs(side(b, a.end)) > epsilon) {
        if (cross === 0) return;
        const tA = sideOfA / cross;
        const tB = -sideOfB / cross;
        if (onEdge(a, tA) && onEdge(b, tB)) addEdgePoint(points, a, tA, b.tangent);
        return;
    }

    const b0 = project(a, b.start);
    const b1 = project(a, b.end);
    const start = Math.max(0, Math.min(b0, b1));
    const end = Math.min(a.length, Math.max(b0, b1));
    if (start > end + epsilon) return;
    if (end - start <= epsilon) {
        addEdgePoint(points, a, (start + end) / 2, b.tangent);
    } else {
        const startPoint = addEdgePoint(points, a, start, b.tangent);
        const endPoint = addEdgePoint(points, a, end, b.tangent);
        const duplicate = segments.some((segment) => (segment.start === startPoint && segment.end === endPoint)
            || (segment.start === endPoint && segment.end === startPoint));
        if (startPoint !== endPoint && !duplicate) {
            segments.push({ start: startPoint, end: endPoint, tangentA: a.tangent, tangentB: b.tangent });
        }
    }
}

function intersectPointWithEdges (point: Readonly<Vec2>, edges: readonly Edge[], points: IntersectionPoint[], pointFirst: boolean): void {
    for (const edge of edges) {
        if (Math.abs(side(edge, point)) > epsilon || !onEdge(edge, project(edge, point))) continue;
        addPoint(points, point.x, point.y, pointFirst ? null : edge.tangent, pointFirst ? edge.tangent : null);
    }
}

function intersectPolygons (a: PolygonBoundary, b: PolygonBoundary): IColliderIntersection2D {
    const points: IntersectionPoint[] = [];
    const segments: IColliderIntersectionSegment2D[] = [];
    const edgesA = getEdges(a.vertices);
    const edgesB = getEdges(b.vertices);
    for (const edgeA of edgesA) {
        for (const edgeB of edgesB) intersectEdges(edgeA, edgeB, points, segments);
    }

    const [pointA] = a.vertices;
    const [pointB] = b.vertices;
    if (pointA && !edgesA.length) intersectPointWithEdges(pointA, edgesB, points, true);
    if (pointB && !edgesB.length) intersectPointWithEdges(pointB, edgesA, points, false);
    if (pointA && pointB && !edgesA.length && !edgesB.length && Vec2.squaredDistance(pointA, pointB) <= epsilon * epsilon) {
        addPoint(points, pointA.x, pointA.y, null, null);
    }

    const overlaps = points.length > 0
        || (!!pointA && Intersection2D.pointInPolygon(pointA, b.vertices))
        || (!!pointB && Intersection2D.pointInPolygon(pointB, a.vertices));
    return { overlaps, points, segments, coincidentBoundary: false };
}

function circleTangent (circle: CircleBoundary, x: number, y: number): Vec2 | null {
    const dx = x - circle.center.x;
    const dy = y - circle.center.y;
    const length = Math.hypot(dx, dy);
    return length > epsilon ? new Vec2(-dy / length, dx / length) : null;
}

function intersectCircleWithPolygon (circle: CircleBoundary, polygon: PolygonBoundary, circleFirst: boolean): IColliderIntersection2D {
    const points: IntersectionPoint[] = [];
    const edges = getEdges(polygon.vertices);
    for (const edge of edges) {
        const distance = Math.abs(side(edge, circle.center));
        if (distance > circle.radius + epsilon) continue;

        const middle = project(edge, circle.center);
        const halfChord = circle.radius - distance <= epsilon ? 0 : Math.sqrt((circle.radius - distance) * (circle.radius + distance));
        const offsets = halfChord ? [middle - halfChord, middle + halfChord] : [middle];
        for (const offset of offsets) {
            if (!onEdge(edge, offset)) continue;
            const t = Math.max(0, Math.min(edge.length, offset));
            const x = edge.start.x + t * edge.tangent.x;
            const y = edge.start.y + t * edge.tangent.y;
            const tangent = circleTangent(circle, x, y);
            addPoint(points, x, y, circleFirst ? tangent : edge.tangent, circleFirst ? edge.tangent : tangent);
        }
    }

    const [vertex] = polygon.vertices;
    const vertexDistance = vertex ? Vec2.distance(vertex, circle.center) : Infinity;
    if (vertex && !edges.length && Math.abs(vertexDistance - circle.radius) <= epsilon) {
        const tangent = circleTangent(circle, vertex.x, vertex.y);
        addPoint(points, vertex.x, vertex.y, circleFirst ? tangent : null, circleFirst ? null : tangent);
    }
    const overlaps = points.length > 0 || vertexDistance <= circle.radius + epsilon
        || Intersection2D.pointInPolygon(circle.center, polygon.vertices);
    return { overlaps, points, segments: [], coincidentBoundary: false };
}

function intersectCircles (a: CircleBoundary, b: CircleBoundary): IColliderIntersection2D {
    const points: IntersectionPoint[] = [];
    const dx = b.center.x - a.center.x;
    const dy = b.center.y - a.center.y;
    const distance = Math.hypot(dx, dy);
    const sum = a.radius + b.radius;
    const difference = Math.abs(a.radius - b.radius);
    const overlaps = distance <= sum + epsilon;
    const coincidentBoundary = distance <= epsilon && difference <= epsilon && sum > 2 * epsilon;
    if (distance <= epsilon && sum <= 2 * epsilon) addPoint(points, a.center.x, a.center.y, null, null);
    if (overlaps && distance > epsilon && distance >= difference - epsilon) {
        const ux = dx / distance;
        const uy = dy / distance;
        const offset = (distance + (a.radius - b.radius) * sum / distance) / 2;
        const x = a.center.x + offset * ux;
        const y = a.center.y + offset * uy;
        const touching = sum - distance <= epsilon || distance - difference <= epsilon;
        const halfChord = touching ? 0 : Math.sqrt(Math.max(0, (a.radius - offset) * (a.radius + offset)));
        for (const sideOffset of halfChord ? [-halfChord, halfChord] : [0]) {
            const px = x - uy * sideOffset;
            const py = y + ux * sideOffset;
            addPoint(points, px, py, circleTangent(a, px, py), circleTangent(b, px, py));
        }
    }
    return { overlaps, points, segments: [], coincidentBoundary };
}

export function intersectColliderBoundaries (a: ColliderBoundary, b: ColliderBoundary): IColliderIntersection2D {
    if (a.type === 'circle') {
        return b.type === 'circle' ? intersectCircles(a, b) : intersectCircleWithPolygon(a, b, true);
    }
    if (b.type === 'circle') return intersectCircleWithPolygon(b, a, false);
    return intersectPolygons(a, b);
}
