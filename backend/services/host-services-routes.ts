// The four routes of the services that the host defines (design:
// docs/plans/2026-12-25-host-monitor-services-design.md, part 3). server.ts registers them and hands
// in who asks, the service and the audit trail.
//
// They are the gate: the page's buttons are a courtesy. In this order: is there such a part, who
// asks, may this person act, is the request of the right form. Everything after that is decided by
// the service (host-services.ts), whose status and body are handed on. The two GET routes answer
// from memory and cause nothing on the host.

import type { Context, Hono } from "hono";
import {
  HOST_SERVICE_ACTIONS,
  writeHostServiceRow,
  type HostServiceAction,
  type HostServices,
  type HostServicesAudit,
  type HostServicesPerson,
  type HostServicesRefusal,
} from "./host-services";
import { isPreviewId, isServiceName, isServiceVerb } from "./host-services-contract";

type HostServicesCaller =
  | { ok: true; person: HostServicesPerson & { auditActorId: string } }
  | { ok: false; status: 401 | 403; body: unknown; reason: string; auditActorId: string | null };

export type HostServicesRouteDeps = {
  /** null: the Monitor or this part is off. Every route answers 404 then, before anything else. */
  services: () => HostServices | null;
  /** Who asks: the Monitor's read decision, and for a real service whether this person may act. */
  caller: (c: Context) => Promise<HostServicesCaller>;
  audit: Pick<HostServicesAudit, "write">;
  now?: () => number;
  /** Gets a fixed text, never an error: its text could name a path. */
  logFailure?: (what: string) => void;
};

const OFF: HostServicesRefusal = { error: "The host's services are off on this server.", reason: "off" };
const INVALID_NAME: HostServicesRefusal = {
  error: "Name one service, in the form in which the host names it, and nothing beside what is asked for.",
  reason: "invalid_name",
};
const INVALID_VERB: HostServicesRefusal = {
  error: "The verb has to be start, stop or restart.",
  reason: "invalid_verb",
};
const INVALID_PREVIEW: HostServicesRefusal = {
  error: "An action needs the id of the look that it was decided on.",
  reason: "invalid_preview",
};
const MAY_NOT_ACT: HostServicesRefusal = {
  error: "You can see the services here. Only an owner or administrator who signed in can start or stop them.",
  reason: "may_not_act",
};

const answer = (status: number, body: unknown): Response =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** The fields of a body, or null when it is no JSON object. */
async function fieldsOf(c: Context): Promise<Record<string, unknown> | null> {
  const body: unknown = await c.req.json().catch(() => null);
  return typeof body === "object" && body !== null && !Array.isArray(body) ? { ...body } : null;
}

/** Has it no field beside these? One too many is no request of this form either. */
const hasOnly = (fields: Record<string, unknown>, names: readonly string[]): boolean =>
  Object.keys(fields).every((field) => names.includes(field));

export function registerHostServicesRoutes(app: Hono, deps: HostServicesRouteDeps): void {
  const {
    audit,
    now = Date.now,
    logFailure = (what: string) => console.error(`[host-services] ${what}`),
  } = deps;

  /** A refusal stands, whether or not it could be recorded. */
  function recordRefusal(
    action: HostServiceAction,
    name: unknown,
    actorUserId: string | null,
    reason: string,
    data: Record<string, unknown>,
  ): void {
    try {
      writeHostServiceRow(audit, {
        actorUserId,
        action,
        // What was sent in place of a name is never written down.
        name: isServiceName(name) ? name : null,
        decision: "deny",
        reason,
        data,
      });
      // It went past the service, which keeps the rows that it read.
      deps.services()?.forgetTrails();
    } catch {
      logFailure("a refusal could not be recorded");
    }
  }

  app.get("/api/host/services", async (c) => {
    const services = deps.services();
    if (services === null) return answer(404, OFF);
    const caller = await deps.caller(c);
    if (!caller.ok) {
      recordRefusal("host.service.read", null, caller.auditActorId, caller.reason, {});
      return answer(caller.status, caller.body);
    }
    return answer(200, services.answer(now(), caller.person));
  });

  app.get("/api/host/service", async (c) => {
    const services = deps.services();
    if (services === null) return answer(404, OFF);
    const name = c.req.query("name");
    const caller = await deps.caller(c);
    if (!caller.ok) {
      recordRefusal("host.service.read", name, caller.auditActorId, caller.reason, {});
      return answer(caller.status, caller.body);
    }
    if (!isServiceName(name)) return answer(400, INVALID_NAME);
    return answer(200, services.one(name, now(), caller.person));
  });

  app.post("/api/host/services/preview", async (c) => {
    const services = deps.services();
    if (services === null) return answer(404, OFF);
    // Read before it is known who asks, for the row of a refusal. It is judged after that.
    const fields = await fieldsOf(c);
    const name = fields?.name;
    const caller = await deps.caller(c);
    // From here to the question to the host nothing is awaited.
    if (!caller.ok) {
      recordRefusal("host.service.preview", name, caller.auditActorId, caller.reason, {});
      return answer(caller.status, caller.body);
    }
    const { person } = caller;
    const refuse = (status: number, body: HostServicesRefusal): Response => {
      recordRefusal("host.service.preview", name, person.auditActorId, body.reason, {});
      return answer(status, body);
    };
    if (!person.mayAct) return refuse(403, MAY_NOT_ACT);
    if (fields === null || !hasOnly(fields, ["name"]) || !isServiceName(name)) return refuse(400, INVALID_NAME);
    const reply = await services.preview(name, person);
    return answer(reply.status, reply.body);
  });

  app.post("/api/host/services/act", async (c) => {
    const services = deps.services();
    if (services === null) return answer(404, OFF);
    const fields = await fieldsOf(c);
    const name = fields?.name;
    const verb = fields?.verb;
    const preview = fields?.preview;
    const caller = await deps.caller(c);
    // From here to the question to the host nothing is awaited.
    const asked = isServiceVerb(verb) ? verb : null;
    if (!caller.ok) {
      // Without a verb it is a refused look: the right is the same, and every action begins with one.
      const action = asked === null ? "host.service.preview" : HOST_SERVICE_ACTIONS[asked];
      recordRefusal(action, name, caller.auditActorId, caller.reason, asked === null ? {} : { verb: asked });
      return answer(caller.status, caller.body);
    }
    const { person } = caller;
    const refuse = (status: number, body: HostServicesRefusal): Response => {
      // Without a verb there is no action to write a row of.
      if (asked !== null) {
        recordRefusal(HOST_SERVICE_ACTIONS[asked], name, person.auditActorId, body.reason, { verb: asked });
      }
      return answer(status, body);
    };
    if (!person.mayAct) {
      // A refusal of the right always has a row. Without a verb it is that of a look: the right is
      // the same one for both, and every action begins with a look.
      if (asked === null) recordRefusal("host.service.preview", name, person.auditActorId, MAY_NOT_ACT.reason, {});
      return refuse(403, MAY_NOT_ACT);
    }
    if (fields === null || !hasOnly(fields, ["name", "verb", "preview"]) || !isServiceName(name)) {
      return refuse(400, INVALID_NAME);
    }
    if (asked === null) return refuse(400, INVALID_VERB);
    if (!isPreviewId(preview)) return refuse(400, INVALID_PREVIEW);
    const reply = await services.act(name, asked, preview, person);
    return answer(reply.status, reply.body);
  });
}
