// Who may start, stop or restart a service that the host defines, and see a preview of it: one
// decision, from the facts of the Setup decision (setup-access.ts; design:
// docs/plans/2026-12-25-host-monitor-services-design.md, part 3).
//
// Reading the Monitor is open to anyone under two modes: a development instance without sign-in,
// and the single-person tunnel. That is fine for a look and not for a button that starts
// something real, so here no mode stands in for a person.

import { decideSetupAccess, type SetupAccessDecision, type SetupAccessFacts } from "./setup-access";

/** Real services: an enabled owner or administrator, whatever the mode. Example services: whoever may read. */
export function decideServiceAct(facts: SetupAccessFacts, isExample: boolean): SetupAccessDecision {
  return decideSetupAccess(isExample ? facts : { ...facts, legacyBypass: false, edgeTunnel: false });
}
