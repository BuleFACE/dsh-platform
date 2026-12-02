import { createEventTap } from "./adapter.js";

export const name = "@dsh/dsh-plugin-event-seam";
export const inject = Object.freeze([]);

/**
 * Register the DSH 0.2.3-alpha.3 event adapter.
 * The four hook signatures are declared by core/session, core/agent, and
 * subagent/subagent; each subscription is effect-scoped and its disposer
 * removes only that registration.
 * @param {object} ctx Plugin Context providing the Cordis event bus.
 * @param {{enabled?: boolean, onEvent?: (event: object) => unknown, onError?: (error: object) => void, now?: () => number}} [config] Adapter configuration.
 * @returns {(() => void) & {errors: object[]}} Idempotent cleanup with observable adapter failures.
 */
export function apply(ctx, config) {
  if (config?.enabled === false) {
    const cleanup = () => {};
    cleanup.errors = [];
    return cleanup;
  }

  const sink = config?.onEvent;
  const tap = createEventTap(ctx, {
    ...(sink === undefined ? {} : { onEvent: sink }),
    ...(config?.onError === undefined ? {} : { onError: config.onError }),
    ...(config?.now === undefined ? {} : { now: config.now }),
  });
  const cleanup = () => tap.dispose();
  Object.defineProperty(cleanup, "errors", {
    enumerable: true,
    get: () => tap.errors,
  });
  return cleanup;
}
