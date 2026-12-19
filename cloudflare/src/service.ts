/** Heating logic behind the tools: caching, limits, zone lookup and confirmation. */
import type { Store } from "./store";
import { TadoClient, TadoError } from "./tado";

export interface Limits {
  minTemp: number;
  maxTemp: number;
  maxDurationMinutes: number;
  stateCacheSeconds: number;
  weatherCacheSeconds: number;
  zonesCacheSeconds: number;
  reserveCalls: number;
}

export const DEFAULT_LIMITS: Limits = {
  minTemp: 5,
  maxTemp: 24,
  maxDurationMinutes: 720,
  stateCacheSeconds: 300,
  weatherCacheSeconds: 900,
  zonesCacheSeconds: 86400,
  reserveCalls: 5,
};

export type Mode = "next_schedule" | "timer" | "manual";
const TERMINATION: Record<Mode, string> = { next_schedule: "NEXT_TIME_BLOCK", timer: "TIMER", manual: "MANUAL" };

interface Zone {
  id: number;
  name: string;
  type: string;
  devices?: unknown[];
}

interface Cached<T> {
  at: number;
  value: T;
}

const get = (o: any, ...path: string[]): any => path.reduce((v, k) => (v && typeof v === "object" ? v[k] : undefined), o);

export class HeatingService {
  constructor(
    private store: Store,
    readonly tado: TadoClient,
    readonly limits: Limits = DEFAULT_LIMITS,
    private now = () => Date.now(),
  ) {}

  // ------------------------------------------------------------ quota + cache

  private async checkQuota(needed = 1, isWrite = false): Promise<void> {
    const q = await this.tado.quota();
    if (q.remaining === null) return;
    if (q.remaining < needed) {
      const mins = q.refillAt ? Math.ceil((q.refillAt - this.now()) / 60000) : null;
      throw new TadoError(`tado's daily API limit is used up (${q.remaining} calls left).${mins ? ` It refills in about ${mins} minutes.` : ""}`);
    }
    if (!isWrite && q.remaining - needed < this.limits.reserveCalls) {
      throw new TadoError(`Only ${q.remaining} tado API calls are left today; keeping them for changes.`);
    }
  }

  private async cached<T>(key: string, ttlSeconds: number, fetchValue: () => Promise<T>, essential = false) {
    const hit = await this.store.get<Cached<T>>(`cache:${key}`);
    const age = hit ? (this.now() - hit.at) / 1000 : Infinity;
    if (hit && age <= ttlSeconds) return { value: hit.value, age, stale: false };
    try {
      await this.checkQuota(1, essential);
    } catch (e) {
      if (hit) return { value: hit.value, age, stale: true };
      throw e;
    }
    const value = await fetchValue();
    await this.store.put(`cache:${key}`, { at: this.now(), value });
    return { value, age: 0, stale: false };
  }

  private meta(age: number, stale: boolean) {
    return {
      data_age_seconds: Math.round(age),
      fetched_at: new Date(this.now()).toISOString(),
      ...(stale ? { stale: true, note: "Daily API quota is low, so this is older cached data." } : {}),
    };
  }

  private async afterWrite() {
    await this.store.delete("cache:zone_states");
    await this.store.delete("cache:home_state");
  }

  // ------------------------------------------------------------ zones

  private async zones(): Promise<Zone[]> {
    return (await this.cached<Zone[]>("zones", this.limits.zonesCacheSeconds, () => this.tado.home("GET", "/zones"), true)).value;
  }

  async resolveZone(zone: string | number): Promise<Zone> {
    const zones = await this.zones();
    const key = String(zone).trim();
    const byId = zones.find((z) => String(z.id) === key);
    if (byId) return byId;
    const lower = key.toLowerCase();
    const exact = zones.filter((z) => z.name.toLowerCase() === lower);
    if (exact.length === 1) return exact[0];
    const partial = zones.filter((z) => z.name.toLowerCase().includes(lower));
    if (partial.length === 1) return partial[0];
    const names = zones.map((z) => `${z.name} (id ${z.id})`).join(", ");
    if (partial.length > 1) throw new TadoError(`'${zone}' matches more than one zone. Zones: ${names}`);
    throw new TadoError(`No zone called '${zone}'. Zones: ${names}`);
  }

  async listZones() {
    const zones = await this.zones();
    return {
      zones: zones.map((z) => ({ id: z.id, name: z.name, type: z.type, devices: z.devices?.length ?? 0 })),
      temperature_limits_celsius: [this.limits.minTemp, this.limits.maxTemp],
    };
  }

  static summarize(zone: Zone, state: any) {
    const setting = state.setting ?? {};
    const overlay = state.overlay;
    const term = get(overlay, "termination") ?? {};
    const out: Record<string, unknown> = {
      zone_id: zone.id,
      name: zone.name,
      type: zone.type,
      power: setting.power,
      target_celsius: get(setting, "temperature", "celsius") ?? null,
      current_celsius: get(state, "sensorDataPoints", "insideTemperature", "celsius") ?? null,
      humidity_percent: get(state, "sensorDataPoints", "humidity", "percentage") ?? null,
      heating_power_percent: get(state, "activityDataPoints", "heatingPower", "percentage") ?? null,
      mode: overlay ? "manual override" : "schedule",
      open_window: Boolean(state.openWindow || state.openWindowDetected),
      online: get(state, "link", "state") !== "OFFLINE",
    };
    if (overlay) {
      const type = term.type ?? term.typeSkillBasedApp;
      out.override_ends =
        { MANUAL: "when you resume the schedule", NEXT_TIME_BLOCK: "at the next schedule change", TIMER: "when the timer runs out" }[
          type as string
        ] ?? "unknown";
      if (term.projectedExpiry) out.override_expires_at = term.projectedExpiry;
    }
    if (state.nextScheduleChange) {
      out.next_schedule_change = {
        at: state.nextScheduleChange.start,
        power: get(state.nextScheduleChange, "setting", "power"),
        target_celsius: get(state.nextScheduleChange, "setting", "temperature", "celsius") ?? null,
      };
    }
    return out;
  }

  async getZoneState(zone?: string | number) {
    const { value, age, stale } = await this.cached<any>("zone_states", this.limits.stateCacheSeconds, () =>
      this.tado.home("GET", "/zoneStates"),
    );
    const states = value?.zoneStates ?? {};
    const zones = zone !== undefined && zone !== null && zone !== "" ? [await this.resolveZone(zone)] : await this.zones();
    return {
      zones: zones.filter((z) => states[String(z.id)]).map((z) => HeatingService.summarize(z, states[String(z.id)])),
      ...this.meta(age, stale),
    };
  }

  async getHomeState() {
    const { value, age, stale } = await this.cached<any>("home_state", this.limits.stateCacheSeconds, () => this.tado.home("GET", "/state"));
    return { presence: value.presence, presence_locked: value.presenceLocked ?? null, ...this.meta(age, stale) };
  }

  async getWeather() {
    const { value, age, stale } = await this.cached<any>("weather", this.limits.weatherCacheSeconds, () => this.tado.home("GET", "/weather"));
    return {
      outside_celsius: get(value, "outsideTemperature", "celsius") ?? null,
      solar_intensity_percent: get(value, "solarIntensity", "percentage") ?? null,
      conditions: get(value, "weatherState", "value") ?? null,
      ...this.meta(age, stale),
    };
  }

  async apiUsage() {
    const q = await this.tado.quota();
    return {
      remaining_today: q.remaining,
      refill_in_seconds: q.refillAt ? Math.max(0, Math.round((q.refillAt - this.now()) / 1000)) : null,
      last_seen_seconds_ago: q.observedAt ? Math.round((this.now() - q.observedAt) / 1000) : null,
      api_calls_total: q.calls,
      reserve_kept_for_changes: this.limits.reserveCalls,
      note: "tado allows 100 calls/day without Auto-Assist, 20,000 with it.",
    };
  }

  // ------------------------------------------------------------ controls

  private validateTemp(t: number): number {
    const { minTemp, maxTemp } = this.limits;
    if (!(t >= minTemp && t <= maxTemp)) {
      throw new TadoError(`${t}°C is outside the allowed range ${minTemp}–${maxTemp}°C (change TADO_MIN_TEMP / TADO_MAX_TEMP to adjust).`);
    }
    return Math.round(t * 10) / 10;
  }

  private termination(mode?: Mode | null, durationMinutes?: number | null): { type: string; seconds?: number } {
    if (durationMinutes !== undefined && durationMinutes !== null) {
      if (mode && mode !== "timer") throw new TadoError("duration_minutes only works with mode 'timer'.");
      if (!(Number.isInteger(durationMinutes) && durationMinutes >= 1 && durationMinutes <= this.limits.maxDurationMinutes)) {
        throw new TadoError(`duration_minutes must be a whole number between 1 and ${this.limits.maxDurationMinutes}.`);
      }
      return { type: "TIMER", seconds: durationMinutes * 60 };
    }
    const m = mode ?? "next_schedule";
    if (m === "timer") throw new TadoError("mode 'timer' needs duration_minutes.");
    if (!(m in TERMINATION)) throw new TadoError("mode must be one of: next_schedule, timer, manual.");
    return { type: TERMINATION[m] };
  }

  private static describe(t: { type: string; seconds?: number }) {
    if (t.type === "TIMER" && t.seconds) return `for ${t.seconds / 60} minutes`;
    if (t.type === "NEXT_TIME_BLOCK") return "until the next schedule change";
    return "until you resume the schedule";
  }

  private overlay(type: string, power: "ON" | "OFF", t: { type: string; seconds?: number }, celsius?: number) {
    return {
      setting: { type, power, ...(celsius !== undefined ? { temperature: { celsius } } : {}) },
      termination: { typeSkillBasedApp: t.type, ...(t.seconds ? { durationInSeconds: t.seconds } : {}) },
    };
  }

  async setTemperature(zone: string, temperature: number, durationMinutes?: number | null, mode?: Mode | null) {
    const z = await this.resolveZone(zone);
    if (z.type !== "HEATING") throw new TadoError(`${z.name} is a ${z.type} zone; only heating zones take a temperature.`);
    const temp = this.validateTemp(Number(temperature));
    const t = this.termination(mode, durationMinutes);
    await this.checkQuota(1, true);
    await this.tado.home("PUT", `/zones/${z.id}/overlay`, this.overlay("HEATING", "ON", t, temp));
    await this.afterWrite();
    return { ok: true, zone: z.name, target_celsius: temp, until: HeatingService.describe(t) };
  }

  async turnOffZone(zone: string, durationMinutes?: number | null, mode?: Mode | null) {
    const z = await this.resolveZone(zone);
    const t = this.termination(mode, durationMinutes);
    await this.checkQuota(1, true);
    await this.tado.home("PUT", `/zones/${z.id}/overlay`, this.overlay(z.type || "HEATING", "OFF", t));
    await this.afterWrite();
    return { ok: true, zone: z.name, power: "OFF", until: HeatingService.describe(t) };
  }

  async resumeSchedule(zone: string) {
    const z = await this.resolveZone(zone);
    await this.checkQuota(1, true);
    await this.tado.home("DELETE", `/zones/${z.id}/overlay`);
    await this.afterWrite();
    return { ok: true, zone: z.name, mode: "schedule" };
  }

  async setPresence(presence: "home" | "away" | "auto", confirm = false) {
    if (!["home", "away", "auto"].includes(presence)) throw new TadoError("presence must be home, away or auto.");
    if (!confirm) {
      return {
        ok: false,
        needs_confirmation: true,
        preview: `Set the whole house to ${presence.toUpperCase()}${presence === "auto" ? " (geofencing decides)" : ""}. Ask the user to confirm, then call again with confirm=true.`,
      };
    }
    await this.checkQuota(1, true);
    if (presence === "auto") await this.tado.home("DELETE", "/presenceLock");
    else await this.tado.home("PUT", "/presenceLock", { homePresence: presence.toUpperCase() });
    await this.afterWrite();
    return { ok: true, presence };
  }

  async boostAll(durationMinutes = 30, temperature?: number | null, confirm = false) {
    const temp = this.validateTemp(Number(temperature ?? this.limits.maxTemp));
    const t = this.termination("timer", durationMinutes);
    const heating = (await this.zones()).filter((z) => z.type === "HEATING");
    if (!heating.length) throw new TadoError("No heating zones found.");
    if (!confirm) {
      return {
        ok: false,
        needs_confirmation: true,
        preview: `Heat all ${heating.length} heating zones (${heating.map((z) => z.name).join(", ")}) to ${temp}°C for ${durationMinutes} minutes. This uses ${heating.length} API calls. Ask the user to confirm, then call again with confirm=true.`,
      };
    }
    await this.checkQuota(heating.length, true);
    const boosted: string[] = [];
    const failed: { zone: string; error: string }[] = [];
    for (const z of heating) {
      try {
        await this.tado.home("PUT", `/zones/${z.id}/overlay`, this.overlay("HEATING", "ON", t, temp));
        boosted.push(z.name);
      } catch (e) {
        failed.push({ zone: z.name, error: String((e as Error).message) });
      }
    }
    await this.afterWrite();
    return { ok: failed.length === 0, boosted, failed, target_celsius: temp, minutes: durationMinutes };
  }

  async resumeAllSchedules(confirm = false) {
    const zones = await this.zones();
    if (!confirm) {
      return {
        ok: false,
        needs_confirmation: true,
        preview: `Cancel manual overrides in all ${zones.length} zones and go back to the schedule. This uses ${zones.length} API calls. Ask the user to confirm, then call again with confirm=true.`,
      };
    }
    await this.checkQuota(zones.length, true);
    const resumed: string[] = [];
    const failed: { zone: string; error: string }[] = [];
    for (const z of zones) {
      try {
        await this.tado.home("DELETE", `/zones/${z.id}/overlay`);
        resumed.push(z.name);
      } catch (e) {
        failed.push({ zone: z.name, error: String((e as Error).message) });
      }
    }
    await this.afterWrite();
    return { ok: failed.length === 0, resumed, failed };
  }
}
