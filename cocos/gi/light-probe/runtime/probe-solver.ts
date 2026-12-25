/**
 * The component owns registration with the scene. The solver owns in-flight
 * work, optional model data, and publication until disposal.
 */
export interface ProbeSolver {
    update(): void;
    refreshSurfaceCache(): Promise<boolean>;
    dispose(): void;
}
