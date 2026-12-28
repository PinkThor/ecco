/**
 * Ecco — frontend entry point.
 *
 * Registers the Ecco drawer tab and wires the backend's command-palette
 * activation message to the tab handle.
 */

import { setupEcco } from "./ecco-frontend";

export function setup(ctx: any): () => void {
  const ecco = setupEcco(ctx);

  // The backend command palette entry asks the drawer to switch to Ecco; the
  // switch itself has to happen here because the frontend owns the tab handle.
  const unsubscribe = ctx.onBackendMessage((payload: any) => {
    if (payload?.type === "ecco:activate-tab") ecco.activate();
  });

  return () => {
    try {
      unsubscribe?.();
    } catch {
      /* ignore */
    }
    ecco.dispose();
  };
}
