// Shared wire protocol for the RC agent, relay, and admin panel.
// Keep this file dependency-free so both server and web can import it.

export type Role = 'device' | 'admin'

export interface AdminRef {
  id: string
  name: string
}

export interface AdminInfo extends AdminRef {
  connectedAt: number
}

export interface AdminsMessage {
  t: 'admins'
  admins: AdminInfo[]
}

export interface AdminActivityMessage {
  t: 'activity'
  ts: number
  text: string
  adminId?: string
  adminName?: string
  deviceId?: string
}

export interface HelloMessage {
  t: 'hello'
  role: Role
  token?: string
  deviceId?: string
  name?: string
  model?: string
  android?: number
  agent?: string
  protocolVersion?: number
}

export interface AppInfo {
  pkg: string
  label: string
  version: string
  code: number
  system: boolean
}

export interface DeviceState {
  online: boolean
  screenOn: boolean
  locked: boolean
  secureLock: boolean
  battery: number
  charging: boolean
  a11y: boolean
  notifAccess: boolean
  deviceOwner: boolean
  stayAwake: boolean
  blackScreen?: boolean
  devicePin?: boolean
  pinFallback?: boolean
  appUnlockPackages?: string[]
  package?: string | null
}

export interface AgentProfile {
  name: string
  phone: string
  consentAt: number
  termsVersion: number
}

export interface SimPermissions {
  readSms: boolean
  sendSms: boolean
  readPhoneState: boolean
  readPhoneNumbers: boolean
  callPhone: boolean
}

export interface SimInfo {
  subId: number
  slotIndex: number
  carrierName?: string | null
  displayName?: string | null
  number?: string | null
  countryIso?: string | null
  mcc?: string | null
  mnc?: string | null
  simState?: string | null
  roaming?: boolean
  dataEnabled?: boolean
  serial?: string | null
  signalLevel?: number | null
  signalDbm?: number | null
}

export interface TelephonyInfo {
  sims: SimInfo[]
  permissions: SimPermissions
  error?: string | null
}

export interface SmsRecord {
  id: string
  address: string
  body: string
  date: number
  read: boolean
  type: number
  subId?: number | null
  slotIndex?: number | null
}

export interface Element {
  i: number
  id: string
  b: [number, number, number, number]
  text?: string | null
  desc?: string | null
  vid?: string | null
  cls: string
  acts: string[]
  editable: boolean
  scrollable: boolean
  clickable: boolean
}

export interface SnapshotMessage {
  t: 'snapshot'
  deviceId: string
  id: string
  ts: number
  w: number
  h: number
  rotation: number
  pkg?: string | null
  activity?: string | null
  image: string // base64 webp, no data: prefix
  elements: Element[]
  nodeCount: number
  maxDepth: number
  elapsedMs: number
  error?: string | null
  secure?: boolean
  /** Set on periodic frames streamed while a macro run is active. */
  live?: boolean
  runId?: string
}

export type Verdict = 'controllable' | 'partial' | 'blocked'

export interface ProbeResult {
  deviceId: string
  pkg: string
  verdict: Verdict
  screenshotOk: boolean
  secureWindow: boolean
  nodeCount: number
  clickableCount: number
  viewIdCount: number
  depth: number
  elapsedMs: number
  error?: string | null
  probedAt: number
}

export interface DeviceSummary {
  id: string
  name: string
  model?: string
  android?: number
  agent?: string
  online: boolean
  lastSeen?: number
  apps?: AppInfo[]
  state?: DeviceState
  probes?: Record<string, ProbeResult>
  telephony?: TelephonyInfo
  profile?: AgentProfile
}

export interface DevicesMessage {
  t: 'devices'
  devices: DeviceSummary[]
}

export interface DeviceMessage {
  t: 'device'
  device: DeviceSummary
}

export interface AppsMessage {
  t: 'apps'
  deviceId: string
  apps: AppInfo[]
}

export interface StateMessage {
  t: 'state'
  deviceId: string
  state: DeviceState
}

export interface ActionResultMessage {
  t: 'actionResult'
  deviceId: string
  cmdId: string
  ok: boolean
  error?: string
  detail?: string | null
  /** Present when a command wants to correlate an async result in the UI. */
  action?: string
}

export interface NotifyPayload {
  /** Name shown on the notification card. Falls back to RC Agent. */
  appName: string
  title: string
  subtitle: string
  message: string
  sound: boolean
  vibration: boolean
}

export interface ProbeMessage {
  t: 'probe'
  deviceId: string
  result: ProbeResult
}

export interface ErrorMessage {
  t: 'error'
  message: string
  /** Machine-readable reason for errors that need special UI handling. */
  code?: string
  /** Present when the error rejects a forwarded command. */
  cmdId?: string
  action?: string
}

export interface HelloOkMessage {
  t: 'helloOk'
  deviceId: string
  /** Present for an authenticated admin connection. */
  adminId?: string
  adminName?: string
}

export interface Selector {
  viewId?: string
  text?: string
  contains?: string
  desc?: string
  descContains?: string
  hint?: string
  hintContains?: string
  focused?: boolean
  editable?: boolean
  /** Match nodes that are clickable, or lie inside a clickable parent. */
  clickable?: boolean
  /** Reject nodes whose visible text contains this value. */
  notContains?: string
  className?: string
  /** Pick the Nth match in tree order, 1-based. Defaults to the first. */
  index?: number | string
  /** Match text, contains, desc, descContains, hint, and hintContains without regard to case. */
  ignoreCase?: boolean
}

export type MacroOp =
  | 'deviceUnlock'
  | 'launch'
  | 'openUri'
  | 'appUnlock'
  | 'waitFor'
  | 'waitForFirst'
  | 'waitForIdle'
  | 'waitForOtp'
  | 'tap'
  | 'tapIfExists'
  | 'tapFirst'
  | 'tapRelative'
  | 'swipe'
  | 'setText'
  | 'enterPin'
  | 'enterDigits'
  | 'scroll'
  | 'globalAction'
  | 'screenshot'
  | 'assert'
  | 'sleep'

export interface MacroStep {
  op: MacroOp
  package?: string
  /** Base URI for `openUri`, e.g. `upi://pay` or an app-specific UPI scheme. */
  uri?: string
  /** Query parameters for `openUri`; values may use `{{param}}`. */
  query?: Record<string, string>
  selector?: Selector
  selectors?: Selector[]
  text?: string
  timeoutMs?: number
  expect?: Selector
  optional?: boolean
  dir?: 'up' | 'down'
  name?: string
  label?: string
  ms?: number
  secretRef?: string
  secret?: boolean
  submit?: boolean
  pinMethod?: 'gesture' | 'click'
  requireActivity?: string
  relativeX?: number
  relativeY?: number
  fallbackSelector?: Selector
  fallbackRelativeX?: number
  fallbackRelativeY?: number
  fromX?: number
  fromY?: number
  toX?: number
  toY?: number
  /** Skip this step unless the run param matches. */
  when?: { param: string; equals?: string; notEquals?: string }
}

export interface MacroParamOption {
  label: string
  value: string | number
  description?: string
  /**
   * Secret used for PIN steps when this option is selected. A step can refer
   * to it with `secretRef: "{{<param>.secretRef}}"`, so each option (bank)
   * can use a different PIN.
   */
  secretRef?: string
}

export interface MacroParam {
  type: 'string' | 'number' | 'select'
  label?: string
  description?: string
  placeholder?: string
  required?: boolean
  default?: string | number
  /** Choices for a `select` param, e.g. bank accounts with per-bank PINs. */
  options?: MacroParamOption[]
}

export interface Macro {
  id: string
  name: string
  appPackage?: string
  params?: Record<string, MacroParam>
  steps: MacroStep[]
  /** Reject a run whose {{amount}} param exceeds this value. */
  maxAmount?: number
  /** True for macros produced by the recorder; scoped to `deviceId`. */
  recorded?: boolean
  /** Device that recorded this macro. Recorded macros only show on that device. */
  deviceId?: string
  /** Display name of the admin who last saved this macro. */
  updatedBy?: string
  createdAt?: number
  updatedAt?: number
}

export type RunStatus = 'running' | 'success' | 'failed' | 'unverified' | 'cancelled'
export type StepStatus = 'ok' | 'failed' | 'unverified' | 'skipped' | 'running'

export interface RunStep {
  i: number
  op: string
  status: StepStatus
  ms?: number
  error?: string | null
  detail?: string | null
  label?: string
  snapshot?: SnapshotMessage
}

export interface RunRecord {
  id: string
  macroId: string
  macroName: string
  deviceId: string
  status: RunStatus
  startedAt: number
  finishedAt?: number
  steps: RunStep[]
  params?: Record<string, unknown>
  error?: string | null
  /** Admin that started the run. */
  ownerId?: string
  ownerName?: string
}

export interface RecordEvent {
  ts: number
  type: 'text' | 'tap' | 'scroll' | 'window'
  app?: string | null
  appLabel?: string | null
  activity?: string | null
  viewId?: string | null
  /** Internal field identity used to separate text written in different fields. */
  fieldKey?: string | null
  className?: string | null
  text?: string | null
  delta?: string | null
  before?: string | null
  label?: string | null
  deltaY?: number | null
  redacted?: boolean
  masked?: boolean
}

export interface MacrosMessage {
  t: 'macros'
  macros: Macro[]
}

export interface MacroSavedMessage {
  t: 'macroSaved'
  macro: Macro
  by?: AdminRef
}

export interface MacroDeletedMessage {
  t: 'macroDeleted'
  macroId: string
  name?: string
  by?: AdminRef
}

export interface RunsMessage {
  t: 'runs'
  runs: RunRecord[]
}

export interface RunStartedMessage {
  t: 'runStarted'
  run: RunRecord
}

export interface RunStepMessage {
  t: 'runStep'
  runId: string
  step: RunStep
}

export interface RunFinishedMessage {
  t: 'runFinished'
  run: RunRecord
}

export interface RecordEventMessage {
  t: 'recordEvent'
  deviceId: string
  event: RecordEvent
  sessionId?: string
}

export interface RecordingStateMessage {
  t: 'recordingState'
  deviceId: string
  recording: boolean
  sessionId?: string
  ownerId?: string
  ownerName?: string
  label?: string
}

export interface PromptMessage {
  t: 'prompt'
  deviceId: string
  runId: string
  promptId: string
  kind: 'otp' | 'text'
  message: string
  ownerId?: string
  ownerName?: string
}

export interface PromptResolvedMessage {
  t: 'promptResolved'
  promptId: string
  deviceId?: string
}

export interface SecretInfo {
  id: string
  name: string
  createdAt: number
}

export interface SecretsMessage {
  t: 'secrets'
  secrets: SecretInfo[]
}

export interface SecretSavedMessage {
  t: 'secretSaved'
  secret: SecretInfo
  by?: AdminRef
}

export interface SecretRevealedMessage {
  t: 'secretRevealed'
  secretId: string
  name: string
  value: string
}

export interface ProfileMessage {
  t: 'profile'
  deviceId: string
  profile: AgentProfile
}

export interface TelephonyMessage extends TelephonyInfo {
  t: 'telephony'
  deviceId: string
}

export interface SmsListMessage {
  t: 'smsList'
  deviceId: string
  messages: SmsRecord[]
  error?: string | null
}

export interface SmsSendResultMessage {
  t: 'smsSendResult'
  deviceId: string
  ok: boolean
  to: string
  detail?: string | null
  error?: string | null
  /** Echoed from smsSend commands so async callers can correlate results. */
  requestId?: string
  cmdId?: string
}

export interface UssdResultMessage {
  t: 'ussdResult'
  deviceId: string
  ok: boolean
  code: string
  response?: string | null
  error?: string | null
  cmdId?: string
}

export type ServerMessage =
  | AdminsMessage
  | AdminActivityMessage
  | DevicesMessage
  | DeviceMessage
  | AppsMessage
  | StateMessage
  | SnapshotMessage
  | ActionResultMessage
  | ProbeMessage
  | ErrorMessage
  | HelloOkMessage
  | MacrosMessage
  | MacroSavedMessage
  | MacroDeletedMessage
  | RunsMessage
  | RunStartedMessage
  | RunStepMessage
  | RunFinishedMessage
  | RecordEventMessage
  | RecordingStateMessage
  | PromptMessage
  | PromptResolvedMessage
  | SecretsMessage
  | SecretSavedMessage
  | SecretRevealedMessage
  | TelephonyMessage
  | ProfileMessage
  | SmsListMessage
  | SmsSendResultMessage
  | UssdResultMessage

export type ActionName =
  | 'listApps'
  | 'snapshot'
  | 'telephonyInfo'
  | 'smsList'
  | 'smsSend'
  | 'callForward'
  | 'wake'
  | 'unlock'
  | 'blackScreen'
  | 'setDevicePin'
  | 'clearDevicePin'
  | 'openEnrollment'
  | 'setAppUnlock'
  | 'clearAppUnlock'
  | 'appUnlock'
  | 'launch'
  | 'tap'
  | 'tapXY'
  | 'setText'
  | 'inputText'
  | 'scroll'
  | 'globalAction'
  | 'probe'
  | 'probeTargets'
  | 'runMacro'
  | 'cancelRun'
  | 'startRecording'
  | 'stopRecording'
  | 'promptResult'
  | 'notify'

export interface CommandMessage {
  t: 'cmd'
  cmdId: string
  deviceId: string
  action: ActionName
  [key: string]: unknown
}

export const TARGET_APPS = [
  'com.whatsapp',
  'com.google.android.apps.nbu.paisa.user',
  'com.phonepe.app',
  'net.one97.paytm',
  'com.android.chrome',
  'com.android.settings'
]

export function isTargetApp(pkg: string): boolean {
  return TARGET_APPS.includes(pkg)
}
