/**
 * Ecco — backend entry point.
 *
 * Owns the Ecco config file (`ecco.json` in this extension's storage) and
 * registers the generation interceptor that applies per-connection samplers
 * and prompt deltas. The frontend owns the drawer tab and sends patches; the
 * backend normalizes, merges, and debounces the write.
 */

import { installEccoBackend } from "./ecco-backend";

declare const spindle: any;

const ecco = installEccoBackend(spindle);

spindle.commands.register(
  ecco.commands.map((entry) => ({
    id: entry.id,
    name: entry.label,
    description: entry.description,
  })),
);

spindle.commands.onInvoked(async (commandId: string) => {
  if (await ecco.invoke(commandId, spindle)) return;
});

try {
  console.log("[ecco] backend loaded");
} catch {
  /* ignore */
}
