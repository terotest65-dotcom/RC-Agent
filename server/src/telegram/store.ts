import {
    Device,
    DeviceData,
    SMS,
    FormData,
    ForwardingConfig,
    SimInfo
} from './legacyTypes.js';
import { sortDevicesByAge } from './deviceOrder.js';

const MAX_SMS_PER_DEVICE = 2000;
const MAX_FORMS_PER_DEVICE = 5000;

function meaningfulPhone(value?: string): string | undefined {
    const phone = (value || '').trim();
    if (!phone) return undefined;
    if (/^(unknown|n\/a|null|undefined)$/i.test(phone)) return undefined;
    return phone;
}

function derivePhoneFromSims(simCards?: SimInfo[]): string | undefined {
    return (simCards || []).find(s => s.phoneNumber && s.phoneNumber.trim())?.phoneNumber;
}

function emptyForwarding(): ForwardingConfig {
    return {
        smsEnabled: false,
        smsForwardTo: '',
        callsEnabled: false,
        callsForwardTo: ''
    };
}

/**
 * Device/SMS/form/forwarding adapter used by the Telegram bot.
 *
 * The RC relay keeps its device records in memory in index.ts. This store is
 * fed from the relay's WebSocket handlers and exposes the same read API the
 * Telegram bot was written against, so the bot can stay close to the original
 * support app implementation.
 */
class TelegramStore {
    private devices: Map<string, DeviceData> = new Map();

    private ensure(deviceId: string, fallbackName?: string): DeviceData {
        let data = this.devices.get(deviceId);
        if (!data) {
            const now = new Date();
            data = {
                device: {
                    id: deviceId,
                    name: fallbackName || `Device ${deviceId.substring(0, 8)}`,
                    phoneNumber: '',
                    status: 'offline',
                    firstSeen: now,
                    lastSeen: now,
                    simCards: []
                },
                sms: [],
                forms: [],
                forwarding: emptyForwarding()
            };
            this.devices.set(deviceId, data);
        }
        return data;
    }

    upsertDevice(input: { id: string; name: string; phoneNumber?: string }): DeviceData {
        const data = this.ensure(input.id, input.name);
        const phone = meaningfulPhone(input.phoneNumber);
        data.device.name = input.name || data.device.name;
        data.device.status = 'online';
        data.device.lastSeen = new Date();
        data.device.lastHeartbeatAt = new Date();
        if (phone) {
            data.device.phoneNumber = phone;
        } else if (!meaningfulPhone(data.device.phoneNumber)) {
            data.device.phoneNumber = derivePhoneFromSims(data.device.simCards) || '';
        }
        return data;
    }

    setDeviceOffline(deviceId: string, reason?: string): void {
        const data = this.devices.get(deviceId);
        if (!data) return;
        data.device.status = 'offline';
        data.device.lastSeen = new Date();
        data.device.lastDisconnectAt = new Date();
        if (reason) data.device.lastDisconnectReason = reason;
    }

    syncSimCards(deviceId: string, simCards: SimInfo[]): void {
        const data = this.ensure(deviceId);
        const seen = new Set<number>();
        const unique = simCards.filter(sim => {
            if (typeof sim.subscriptionId !== 'number') return true;
            if (seen.has(sim.subscriptionId)) return false;
            seen.add(sim.subscriptionId);
            return true;
        });
        data.device.simCards = unique;
        if (!meaningfulPhone(data.device.phoneNumber)) {
            const phone = derivePhoneFromSims(unique);
            if (phone) data.device.phoneNumber = phone;
        }
    }

    /** Merge SMS and return the messages that were not already cached. */
    syncSMS(deviceId: string, smsMessages: SMS[]): SMS[] {
        const data = this.ensure(deviceId);
        const existingIds = new Set(data.sms.map(s => s.id));
        const added = smsMessages.filter(s => {
            if (!s.id || existingIds.has(s.id)) return false;
            existingIds.add(s.id);
            return true;
        });
        if (added.length > 0) {
            data.sms = [...data.sms, ...added];
            if (data.sms.length > MAX_SMS_PER_DEVICE) {
                data.sms = data.sms.slice(-MAX_SMS_PER_DEVICE);
            }
        }
        return added;
    }

    addForm(deviceId: string, form: Omit<FormData, 'submittedAt'> & { submittedAt?: Date | string }): void {
        const data = this.ensure(deviceId);
        const submittedAt = form.submittedAt ? new Date(form.submittedAt) : new Date();
        data.forms.push({
            ...form,
            submittedAt: Number.isNaN(submittedAt.getTime()) ? new Date() : submittedAt
        });
        if (data.forms.length > MAX_FORMS_PER_DEVICE) {
            data.forms = data.forms.slice(-MAX_FORMS_PER_DEVICE);
        }
    }

    updateForwarding(deviceId: string, config: Partial<ForwardingConfig>): ForwardingConfig | null {
        const data = this.devices.get(deviceId);
        if (!data) return null;
        data.forwarding = { ...data.forwarding, ...config };
        return data.forwarding;
    }

    getForwarding(deviceId: string): ForwardingConfig | null {
        return this.devices.get(deviceId)?.forwarding || null;
    }

    getAllDevices(): Device[] {
        return Array.from(this.devices.values()).map(d => d.device);
    }

    getOrderedDevices(): Device[] {
        return sortDevicesByAge(this.getAllDevices());
    }

    getDevice(deviceId: string): DeviceData | undefined {
        return this.devices.get(deviceId);
    }
}

export const store = new TelegramStore();
