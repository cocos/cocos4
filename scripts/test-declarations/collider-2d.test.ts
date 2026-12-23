import { Collider2D, ECollider2DType } from 'cc';

// All projects consume the same declaration bundle, including Builtin and Box2D v2.
const labels: Record<ECollider2DType, string> = {
    [ECollider2DType.None]: 'none',
    [ECollider2DType.BOX]: 'box',
    [ECollider2DType.CIRCLE]: 'circle',
    [ECollider2DType.POLYGON]: 'polygon',
};

export function colliderLabel (collider: Collider2D): string {
    const kind = collider.TYPE;
    switch (kind) {
    case ECollider2DType.None:
    case ECollider2DType.BOX:
    case ECollider2DType.CIRCLE:
    case ECollider2DType.POLYGON:
        return labels[kind];
    default: {
        const exhaustive: never = kind;
        return exhaustive;
    }
    }
}
