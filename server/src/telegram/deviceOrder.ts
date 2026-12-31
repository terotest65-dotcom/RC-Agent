// Stable device ordering used for the "device number" (#1 = oldest device).
//
// IMPORTANT: never order by lastSeen. lastSeen is refreshed on every heartbeat
// and reconnect, which made a reconnecting device jump to the end of the list
// and change its #. firstSeen is set once when the device first registers and
// is persisted with the store.

export interface DeviceOrderFields {
    id: string;
    firstSeen?: Date | string | null;
    lastSeen?: Date | string | null;
}

function toTime(value: Date | string | null | undefined): number | null {
    if (value === null || value === undefined) return null;
    const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return Number.isFinite(time) ? time : null;
}

/** First-seen time, falling back to last-seen for legacy records. */
export function deviceAgeTime(device: DeviceOrderFields): number {
    return toTime(device.firstSeen) ?? toTime(device.lastSeen) ?? 0;
}

/** Deterministic oldest-first comparison with id as a tiebreaker. */
export function compareDevicesByAge(a: DeviceOrderFields, b: DeviceOrderFields): number {
    const diff = deviceAgeTime(a) - deviceAgeTime(b);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
}

export function sortDevicesByAge<T extends DeviceOrderFields>(devices: T[]): T[] {
    return [...devices].sort(compareDevicesByAge);
}

/** Map of deviceId -> stable 1-based device number. */
export function getDeviceNumberMap<T extends DeviceOrderFields>(devices: T[]): Map<string, number> {
    const map = new Map<string, number>();
    sortDevicesByAge(devices).forEach((device, index) => map.set(device.id, index + 1));
    return map;
}
