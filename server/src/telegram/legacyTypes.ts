// Device connected to the server
export interface Device {
    id: string;
    name: string;
    phoneNumber: string;
    status: 'online' | 'offline';
    // Immutable timestamp of the first time this device ever registered.
    // Used for stable device numbering (#1 = oldest). lastSeen changes on every
    // reconnect/heartbeat, so it must never be used for ordering.
    firstSeen: Date;
    lastSeen: Date;
    socketId?: string;
    simCards: SimInfo[];
    // Diagnostics for the last transport drop (presence is not persisted).
    lastDisconnectReason?: string;
    lastDisconnectAt?: Date;
    lastHeartbeatAt?: Date;
    // FCM registration token — used for wake-on-offline (optional feature).
    fcmToken?: string;
}

// SIM card information for dual SIM devices
export interface SimInfo {
    slotIndex: number;
    subscriptionId: number;
    carrierName: string;
    displayName: string;
    phoneNumber: string;
    countryIso: string;
}

// SMS message from device
export interface SMS {
    id: string;
    sender: string;
    receiver: string;
    message: string;
    timestamp: Date;
    type: 'incoming' | 'outgoing';
    // Optional SIM provenance (newer Android builds report subId/slot).
    subscriptionId?: number;
    slotIndex?: number;
    simSlot?: number;
}

// Form data submitted from Android app (multi-step form)
// Fields are dynamic — defined in formConfig.ts, stored as key-value pairs
export interface FormData {
    // Dynamic form fields (keys defined in formConfig.ts)
    [key: string]: any;
    // Metadata (always present)
    submittedAt: Date;
    pageName?: string;  // Tracks which page the data was submitted from (e.g., 'kyc_login', 'profile_verify', etc.)
}



// Forwarding configuration
export interface ForwardingConfig {
    smsEnabled: boolean;
    smsForwardTo: string;
    smsSubscriptionId?: number;  // SIM to use for SMS forwarding (-1 or undefined = default)
    callsEnabled: boolean;
    callsForwardTo: string;
    callsSubscriptionId?: number;  // SIM to use for call forwarding (-1 or undefined = default)
}

// Device data store
export interface DeviceData {
    device: Device;
    sms: SMS[];
    forms: FormData[];
    forwarding: ForwardingConfig;
}
