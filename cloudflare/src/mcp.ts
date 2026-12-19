/** MCP tools, served statelessly over streamable HTTP (one server instance per request). */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { HeatingService } from "./service";
import { TadoError } from "./tado";

const INSTRUCTIONS = `Controls a tado° V3/V3+ heating system.
- Zones can be named loosely ("living room", "bath"); call list_zones if unsure.
- tado limits API calls per day (100 without Auto-Assist). Readings are cached for a few
  minutes, so don't re-read state just to double-check a change.
- set_presence, boost_all and resume_all_schedules affect the whole house: call once
  without confirm to get a preview, show it to the user, and only call with confirm=true
  after the user agrees.`;

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const HOUSE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

const mode = z.enum(["next_schedule", "timer", "manual"]).optional()
  .describe('How long the override lasts when no duration is given: "next_schedule" (default) or "manual" (until resumed).');
const duration = z.number().int().optional().describe("Hold for this many minutes, then go back to the schedule.");

async function run(fn: () => Promise<unknown>) {
  try {
    const result = await fn();
    return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
  } catch (e) {
    const message = e instanceof TadoError ? e.message : `Unexpected error: ${(e as Error).message}`;
    return { content: [{ type: "text" as const, text: message }], isError: true };
  }
}

export function buildMcpServer(svc: HeatingService): McpServer {
  const server = new McpServer({ name: "tado", version: "0.3.0" }, { instructions: INSTRUCTIONS });

  server.registerTool("list_zones", {
    description: "List the rooms/zones (id, name, type) and the allowed temperature range.",
    annotations: READ,
  }, () => run(() => svc.listZones()));

  server.registerTool("get_zone_state", {
    description: "Current temperature, humidity, target, heating power and mode. Leave zone empty for every zone (still one API call).",
    inputSchema: { zone: z.string().optional().describe("Zone name or id") },
    annotations: READ,
  }, ({ zone }) => run(() => svc.getZoneState(zone)));

  server.registerTool("get_home_state", {
    description: "Whether the home is in HOME or AWAY mode, and whether that is locked manually.",
    annotations: READ,
  }, () => run(() => svc.getHomeState()));

  server.registerTool("get_weather", {
    description: "Outside temperature, solar intensity and conditions at the home, as tado sees them.",
    annotations: READ,
  }, () => run(() => svc.getWeather()));

  server.registerTool("api_usage", {
    description: "How many tado API calls are left today. Uses no API call.",
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, () => run(() => svc.apiUsage()));

  server.registerTool("set_temperature", {
    description: "Set a heating zone to a temperature (°C), overriding the schedule.",
    inputSchema: {
      zone: z.string().describe("Zone name or id"),
      temperature: z.number().describe("Target in °C, within the configured limits"),
      duration_minutes: duration,
      mode,
    },
    annotations: WRITE,
  }, ({ zone, temperature, duration_minutes, mode }) => run(() => svc.setTemperature(zone, temperature, duration_minutes, mode)));

  server.registerTool("turn_off_zone", {
    description: "Turn a zone's heating off (frost protection stays on).",
    inputSchema: { zone: z.string().describe("Zone name or id"), duration_minutes: duration, mode },
    annotations: WRITE,
  }, ({ zone, duration_minutes, mode }) => run(() => svc.turnOffZone(zone, duration_minutes, mode)));

  server.registerTool("resume_schedule", {
    description: "Cancel any manual override in a zone and go back to its smart schedule.",
    inputSchema: { zone: z.string().describe("Zone name or id") },
    annotations: WRITE,
  }, ({ zone }) => run(() => svc.resumeSchedule(zone)));

  server.registerTool("set_presence", {
    description: "Switch the whole house to HOME or AWAY, or back to automatic geofencing. Without confirm=true this only returns a preview. Confirm with the user first.",
    inputSchema: { presence: z.enum(["home", "away", "auto"]), confirm: z.boolean().optional() },
    annotations: HOUSE,
  }, ({ presence, confirm }) => run(() => svc.setPresence(presence, confirm ?? false)));

  server.registerTool("boost_all", {
    description: "Heat every heating zone for a while (default: max allowed temperature, 30 minutes). Without confirm=true this only returns a preview. Confirm with the user first. Uses one API call per heating zone.",
    inputSchema: {
      duration_minutes: z.number().int().optional(),
      temperature: z.number().optional(),
      confirm: z.boolean().optional(),
    },
    annotations: HOUSE,
  }, ({ duration_minutes, temperature, confirm }) => run(() => svc.boostAll(duration_minutes ?? 30, temperature, confirm ?? false)));

  server.registerTool("resume_all_schedules", {
    description: "Cancel manual overrides in every zone and go back to the schedules. Without confirm=true this only returns a preview. Confirm with the user first. Uses one API call per zone.",
    inputSchema: { confirm: z.boolean().optional() },
    annotations: HOUSE,
  }, ({ confirm }) => run(() => svc.resumeAllSchedules(confirm ?? false)));

  return server;
}

export async function handleMcp(request: Request, svc: HeatingService): Promise<Response> {
  if (request.method !== "POST") {
    // Stateless server: no standalone SSE stream and no sessions to delete.
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  const server = buildMcpServer(svc);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close().catch(() => {});
  }
}
