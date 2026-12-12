import { type ModelRegistryAdapter, type RoutingModel, type RoutingRegistrySource } from "../../maestro/core/routing.ts";
export declare function wrapPiModelRegistry(registry: RoutingRegistrySource): ModelRegistryAdapter;
interface SessionModelContext {
    modelRegistry: RoutingRegistrySource;
    scopedModels?: readonly {
        model: RoutingModel;
    }[];
}
/**
 * Re-resolve this session's scope from the `enabledModels` pi's settings hold
 * now. On a session pi just created, its own scope is fresh: record the
 * settings it came from. On /reload, when those settings changed (or this
 * build never saw them), resolve them with pi's own pattern rules and use that
 * scope until the session changes its scope itself (/scoped-models); such a
 * pick then stands through later reloads until the settings change again.
 * Returns a promise only when it resolves patterns, so other session starts
 * stay synchronous.
 */
export declare function refreshSessionModelScope(pi: {
    getSettings?: () => {
        enabledModels?: string[];
    };
}, ctx: SessionModelContext, event: {
    reason?: string;
} | undefined, argv?: readonly string[]): Promise<void> | undefined;
export declare function sessionModelRegistry(ctx: SessionModelContext, env?: NodeJS.ProcessEnv): ModelRegistryAdapter;
/** The models a scoped session's catalog lists, or undefined when unscoped. */
export declare function sessionScopedModels(ctx: SessionModelContext, registry: ModelRegistryAdapter): RoutingModel[] | undefined;
export {};
//# sourceMappingURL=model-registry.d.ts.map