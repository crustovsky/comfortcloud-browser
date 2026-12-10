// What the Live page may change on the unit, and the body Panasonic's cloud
// expects for each change. Pure: the limits come from the last status read.

import type { DeviceStatus } from "./panasonic";

// The codes written for a mode are not the ones read back (1 heat, 2 cool,
// 3 and 4 auto), so a read value must never be sent as it is.
const MODE: Record<string, number> = { heat: 2, cool: 3, auto: 8 };

export const SETTABLE = ["zone1", "zone2", "tank", "quiet", "powerful", "force_dhw", "mode"];

const whole = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

// The body for one change, or the reason it cannot be made.
export function changeBody(key: string, value: unknown, st: DeviceStatus): Record<string, unknown> | string {
  const zones = st.zoneStatus ?? [];
  const tank = st.tankStatus;

  if (key === "zone1" || key === "zone2") {
    // A zone's target: a temperature, or the shift of its heating curve.
    const zone = zones.find((z) => z.zoneId === (key === "zone1" ? 1 : 2));
    if (!zone || zone.heatMin == null || zone.heatMax == null) return "the unit reports no such zone";
    if (!whole(value, zone.heatMin, zone.heatMax)) return `${key} takes a whole number from ${zone.heatMin} to ${zone.heatMax}`;
    return { zoneStatus: [{ zoneId: zone.zoneId, heatSet: value }] };
  }
  if (key === "tank") {
    if (!tank || tank.heatMin == null || tank.heatMax == null) return "the unit reports no hot water tank";
    if (!whole(value, tank.heatMin, tank.heatMax)) return `tank takes a whole number from ${tank.heatMin} to ${tank.heatMax}`;
    return { tankStatus: { heatSet: value } };
  }
  if (key === "quiet") return whole(value, 0, 3) ? { quietMode: value } : "quiet takes 0 to 3";
  // Written as powerfulRequest, read back as powerful.
  if (key === "powerful") return whole(value, 0, 3) ? { powerfulRequest: value } : "powerful takes 0 (off), 1 (30 min), 2 (60 min) or 3 (90 min)";
  if (key === "force_dhw") {
    if (!tank) return "the unit reports no hot water tank";
    return whole(value, 0, 1) ? { forceDHW: value } : "force_dhw takes 0 or 1";
  }
  if (key === "mode") {
    const mode = MODE[String(value)];
    if (mode == null) return "mode takes heat, cool or auto";
    if (mode !== MODE.heat && !st.coolMode) return "this unit cannot cool";
    // The mode travels with what is switched on. That stays as it is: turning
    // the unit, a zone or the tank on or off is not offered here.
    const on = zones.some((z) => z.operationStatus === 1) || tank?.operationStatus === 1;
    if (!on) return "the unit is switched off";
    return {
      operationMode: mode,
      operationStatus: 1,
      zoneStatus: zones.map((z) => ({ zoneId: z.zoneId, operationStatus: z.operationStatus ?? 0 })),
      tankStatus: { operationStatus: tank?.operationStatus ?? 0 },
    };
  }
  return `${key} cannot be set`;
}
