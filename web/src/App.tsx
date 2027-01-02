import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ActionName,
  AdminInfo,
  AdminRef,
  AppInfo,
  DeviceSummary,
  Element,
  Macro,
  MacroParam,
  NotifyPayload,
  PromptMessage,
  RecordEvent,
  RunRecord,
  SecretInfo,
  ServerMessage,
  SimInfo,
  SmsRecord,
  SnapshotMessage,
  TelephonyInfo
} from '../../shared/protocol'

const WS_URL = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws`

const DEFAULT_MACRO = `{
  "name": "Chrome — open example.com",
  "appPackage": "com.android.chrome",
  "steps": [
    { "op": "launch", "package": "com.android.chrome" },
    { "op": "waitForIdle" },
    { "op": "screenshot", "label": "chrome" }
  ]
}`

type Tab =
  | 'control'
  | 'notify'
  | 'phone'
  | 'macros'
  | 'recorder'
  | 'recorded'
  | 'runs'
  | 'secrets'
type IconName =
  | 'control'
  | 'notify'
  | 'phone'
  | 'macros'
  | 'recorder'
  | 'recorded'
  | 'runs'
  | 'secrets'
  | 'camera'
  | 'activity'
  | 'close'
  | 'check'
  | 'bell'
  | 'screen'
  | 'battery'
  | 'app'
  | 'alert'
  | 'sun'
  | 'unlock'
  | 'lock'
  | 'back'
  | 'home'
  | 'eye'
  | 'eye-off'

const TABS: Array<{ key: Tab; label: string; icon: IconName }> = [
  { key: 'control', label: 'Control', icon: 'control' },
  { key: 'notify', label: 'Notify', icon: 'notify' },
  { key: 'phone', label: 'Phone', icon: 'phone' },
  { key: 'macros', label: 'Macros', icon: 'macros' },
  { key: 'recorder', label: 'Recorder', icon: 'recorder' },
  { key: 'recorded', label: 'Recorded', icon: 'recorded' },
  { key: 'runs', label: 'Runs', icon: 'runs' },
  { key: 'secrets', label: 'Secrets', icon: 'secrets' }
]

const TAB_LABELS: Record<Tab, string> = {
  control: 'Control',
  notify: 'Notify',
  phone: 'Phone',
  macros: 'Macros',
  recorder: 'Recorder',
  recorded: 'Recorded',
  runs: 'Runs',
  secrets: 'Secrets'
}

const EMPTY_NOTIFY: NotifyPayload = {
  appName: 'RC Agent',
  title: '',
  subtitle: '',
  message: '',
  sound: true,
  vibration: true
}

const NEW_MACRO_ID = '__new__'

interface ActiveSession {
  id: string
  appPackage?: string
  appLabel?: string
  name?: string
  ownerId?: string
  ownerName?: string
}

interface PendingCommand {
  action: ActionName
  deviceId: string
  trackBusy: boolean
}

function nowLabel() {
  return new Date().toLocaleTimeString()
}

const HAS_MASK = /[•●○◦∙·⋅▪▫■□◆◇‣⁃⦁⦿⊙◉*]/
const STRIP_MASK = /[•●○◦∙·⋅▪▫■□◆◇‣⁃⦁⦿⊙◉*]/g

function isMaskedTextValue(value: string, marked: boolean) {
  if (marked) return true
  if (HAS_MASK.test(value)) return true
  if (value.includes('_')) return true
  if (!value || !/^[\s\d]+$/.test(value)) return false
  const spaces = value.length - (value.match(/\d/g)?.length ?? 0)
  return spaces >= 2
}

function maskedVisibleDigits(value: string) {
  return value.replace(STRIP_MASK, '').replace(/[_\s]+/g, '')
}

type NormalizedRecordEvent = RecordEvent & { segment?: string }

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

/**
 * Masked fields often report "1", "•2", "••3", "•••4". Strip the mask
 * characters and accumulate the visible characters so each step reads as
 * "1", "12", "123", "1234". Already-cleaned events pass through unchanged.
 *
 * Text written in a different field, after another interaction, or in a later
 * typing burst gets a new segment so the typed-text list keeps entries separate
 * instead of merging them by class name.
 */
function normalizeRecordEvents(events: RecordEvent[]): NormalizedRecordEvent[] {
  const chronological = [...events].reverse()
  const active = new Map<
    string,
    {
      segment: string
      text: string
      visible: string
      lastSeq: number
      lastTs: number
    }
  >()
  const normalized: NormalizedRecordEvent[] = []
  let lastTextSeq = -1
  let lastBarrierSeq = -1
  let segmentCounter = 0

  for (const [seq, event] of chronological.entries()) {
    if (event.type !== 'text' || event.redacted) {
      lastBarrierSeq = seq
      normalized.push(event)
      continue
    }

    const fieldKey = recordFieldKey(event)
    const raw = event.text ?? ''
    const maskedRaw = isMaskedTextValue(raw, event.masked === true)
    const previous = active.get(fieldKey)
    const gap = previous ? event.ts - previous.lastTs : Number.POSITIVE_INFINITY
    const changedText =
      !maskedRaw &&
      !!previous &&
      !!previous.text &&
      !!raw &&
      !raw.startsWith(previous.text) &&
      !previous.text.startsWith(raw)
    const newRun =
      !previous ||
      previous.lastSeq !== lastTextSeq ||
      lastBarrierSeq > previous.lastSeq ||
      gap > RECORD_TEXT_GAP_MS ||
      changedText
    const segment = newRun
      ? `${fieldKey}#${++segmentCounter}`
      : previous!.segment

    if (maskedRaw) {
      const clean = maskedVisibleDigits(raw)
      const typedSoFar = newRun ? '' : previous?.text ?? ''
      const previousVisible = newRun ? '' : previous?.visible ?? ''
      const appended =
        clean === ''
          ? ''
          : typedSoFar.endsWith(clean)
            ? ''
            : clean.startsWith(previousVisible)
              ? clean.slice(previousVisible.length)
              : clean
      const next = typedSoFar + appended
      active.set(fieldKey, {
        segment,
        text: next,
        visible: clean,
        lastSeq: seq,
        lastTs: event.ts
      })
      normalized.push({
        ...event,
        segment,
        text: next,
        delta: appended,
        before: typedSoFar,
        masked: true
      })
    } else {
      active.set(fieldKey, {
        segment,
        text: raw,
        visible: raw,
        lastSeq: seq,
        lastTs: event.ts
      })
      normalized.push({
        ...event,
        segment,
        masked: event.masked ?? false
      })
    }
    lastTextSeq = seq
  }

  return normalized.reverse()
}

export default function App() {
  const [connected, setConnected] = useState(false)
  const [adminInfo, setAdminInfo] = useState<AdminRef | null>(null)
  const [admins, setAdmins] = useState<AdminInfo[]>([])
  const [devices, setDevices] = useState<DeviceSummary[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState<SnapshotMessage | null>(null)
  const [liveSnapshot, setLiveSnapshot] = useState<SnapshotMessage | null>(null)
  const [busy, setBusy] = useState(false)
  const [log, setLog] = useState<string[]>([])
  const [editing, setEditing] = useState<{ element: Element; text: string } | null>(null)

  const [tab, setTab] = useState<Tab>('control')
  const [macros, setMacros] = useState<Macro[]>([])
  const [macroDraft, setMacroDraft] = useState(DEFAULT_MACRO)
  const [macroError, setMacroError] = useState<string | null>(null)
  const [macroDirty, setMacroDirty] = useState(false)
  const [editingMacroId, setEditingMacroId] = useState<string | null>(null)
  const [runs, setRuns] = useState<RunRecord[]>([])
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [runNotice, setRunNotice] = useState<{
    ok: boolean
    text: string
  } | null>(null)
  const [recording, setRecording] = useState(false)
  const [recordEvents, setRecordEvents] = useState<RecordEvent[]>([])

  const [secrets, setSecrets] = useState<SecretInfo[]>([])
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, string>>({})
  const [secretName, setSecretName] = useState('')
  const [secretValue, setSecretValue] = useState('')
  const [prompt, setPrompt] = useState<PromptMessage | null>(null)
  const [promptValue, setPromptValue] = useState('')
  const [gridMode, setGridMode] = useState(false)
  const [activeSession, setActiveSession] = useState<ActiveSession | null>(null)
  const [typing, setTyping] = useState('')
  const [showLog, setShowLog] = useState(false)
  const [appQuery, setAppQuery] = useState('')
  const [macroQuery, setMacroQuery] = useState('')
  const [recordedQuery, setRecordedQuery] = useState('')
  const [selectedRecordedId, setSelectedRecordedId] = useState<string | null>(null)
  const [macroEditorOpen, setMacroEditorOpen] = useState(false)
  const [smsMessages, setSmsMessages] = useState<SmsRecord[]>([])
  const [smsLoading, setSmsLoading] = useState(false)
  const [smsPending, setSmsPending] = useState(false)
  const [forwardPending, setForwardPending] = useState(false)
  const [phoneNotice, setPhoneNotice] = useState<{
    ok: boolean
    text: string
    scope: 'sms' | 'forward' | 'list'
  } | null>(null)
  const [notifyDraft, setNotifyDraft] = useState<NotifyPayload>(EMPTY_NOTIFY)
  const [notifyPending, setNotifyPending] = useState(false)
  const [notifyNotice, setNotifyNotice] = useState<{
    ok: boolean
    text: string
  } | null>(null)
  const [authed, setAuthed] = useState<boolean | null>(null)
  const [password, setPassword] = useState('')
  const [loginError, setLoginError] = useState<string | null>(null)
  const [loginBusy, setLoginBusy] = useState(false)

  const wsRef = useRef<WebSocket | null>(null)
  const selectedRef = useRef<string | null>(null)
  const activeSessionRef = useRef<ActiveSession | null>(null)
  const adminInfoRef = useRef<AdminRef | null>(null)
  const editingMacroIdRef = useRef<string | null>(null)
  const macroDirtyRef = useRef(false)
  const macroEditorOpenRef = useRef(false)
  const promptRef = useRef<PromptMessage | null>(null)
  const pendingCmdsRef = useRef<Map<string, PendingCommand>>(new Map())
  const recordingByDeviceRef = useRef<Record<string, ActiveSession>>({})
  const pendingEditorSaveRef = useRef<{ id: string | null; isNew: boolean } | null>(
    null
  )

  const appendLog = useCallback((line: string) => {
    setLog((prev) => [`${nowLabel()}  ${line}`, ...prev].slice(0, 250))
  }, [])

  useEffect(() => {
    let mounted = true
    fetch('/api/session', { credentials: 'same-origin', cache: 'no-store' })
      .then((res) => {
        if (mounted) setAuthed(res.ok)
      })
      .catch(() => {
        if (mounted) setAuthed(false)
      })
    return () => {
      mounted = false
    }
  }, [])

  const login = useCallback(async () => {
    if (!password) return
    setLoginBusy(true)
    setLoginError(null)
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password })
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setLoginError(data.error ?? 'Sign in failed')
        return
      }
      setPassword('')
      setSelectedId(null)
      setAuthed(true)
      appendLog('signed in')
    } catch {
      setLoginError('Could not reach the relay')
    } finally {
      setLoginBusy(false)
    }
  }, [appendLog, password])

  const logout = useCallback(async () => {
    try {
      await fetch('/api/logout', {
        method: 'POST',
        credentials: 'same-origin'
      })
    } catch {
      // Clear the local session anyway.
    }
    wsRef.current?.close()
    pendingCmdsRef.current.clear()
    setBusy(false)
    setAuthed(false)
    setSelectedId(null)
    setDevices([])
    setAdmins([])
    setAdminInfo(null)
    appendLog('signed out')
  }, [appendLog])

  useEffect(() => {
    selectedRef.current = selectedId
  }, [selectedId])

  useEffect(() => {
    if (!showLog) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowLog(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [showLog])

  useEffect(() => {
    activeSessionRef.current = activeSession
  }, [activeSession])

  useEffect(() => {
    adminInfoRef.current = adminInfo
  }, [adminInfo])

  useEffect(() => {
    editingMacroIdRef.current = editingMacroId
  }, [editingMacroId])

  useEffect(() => {
    macroDirtyRef.current = macroDirty
  }, [macroDirty])

  useEffect(() => {
    macroEditorOpenRef.current = macroEditorOpen
  }, [macroEditorOpen])

  useEffect(() => {
    promptRef.current = prompt
  }, [prompt])

  const sendRaw = useCallback(
    (message: object) => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        appendLog('not connected')
        return
      }
      ws.send(JSON.stringify(message))
    },
    [appendLog]
  )

  const finishPendingCommand = useCallback((cmdId: string | undefined) => {
    if (!cmdId) return undefined
    const meta = pendingCmdsRef.current.get(cmdId)
    if (!meta) return undefined
    pendingCmdsRef.current.delete(cmdId)
    if (meta.trackBusy) {
      const stillBusy = [...pendingCmdsRef.current.values()].some(
        (entry) => entry.trackBusy
      )
      if (!stillBusy) setBusy(false)
    }
    return meta
  }, [])

  const sendCmd = useCallback(
    (
      deviceId: string,
      action: ActionName,
      extra: Record<string, unknown> = {},
      trackBusy = true
    ) => {
      const cmdId = crypto.randomUUID()
      pendingCmdsRef.current.set(cmdId, { action, deviceId, trackBusy })
      if (trackBusy) setBusy(true)
      sendRaw({ t: 'cmd', cmdId, deviceId, action, ...extra })
      const logged: Record<string, unknown> = { ...extra }
      if ('pin' in logged) logged.pin = '••••'
      if ('secret' in logged) logged.secret = '••••'
      appendLog(
        `→ ${action} ${Object.keys(logged).length ? JSON.stringify(logged) : ''}`
      )
      return cmdId
    },
    [appendLog, sendRaw]
  )

  const loadPhone = useCallback(
    (deviceId: string) => {
      setSmsLoading(true)
      setPhoneNotice(null)
      sendCmd(deviceId, 'telephonyInfo', {}, false)
      sendCmd(deviceId, 'smsList', { limit: 50 }, false)
    },
    [sendCmd]
  )

  const sendSmsNow = useCallback(
    (to: string, body: string, subId: number) => {
      if (!selectedId) return
      setSmsPending(true)
      setPhoneNotice(null)
      sendCmd(selectedId, 'smsSend', { to, body, subId }, false)
    },
    [selectedId, sendCmd]
  )

  const forwardNow = useCallback(
    (code: string, subId: number) => {
      if (!selectedId) return
      setForwardPending(true)
      setPhoneNotice(null)
      sendCmd(selectedId, 'callForward', { code, subId }, false)
    },
    [selectedId, sendCmd]
  )

  const sendNotify = useCallback(() => {
    if (!selectedId) return
    setNotifyPending(true)
    setNotifyNotice(null)
    sendCmd(selectedId, 'notify', { ...notifyDraft }, false)
  }, [notifyDraft, selectedId, sendCmd])

  const handleMessage = useCallback(
    (msg: ServerMessage) => {
      switch (msg.t) {
        case 'helloOk': {
          if (msg.adminId && msg.adminName) {
            const info = { id: msg.adminId, name: msg.adminName }
            adminInfoRef.current = info
            setAdminInfo(info)
          }
          break
        }
        case 'admins': {
          setAdmins(msg.admins)
          const me = adminInfoRef.current
          if (me) {
            const current = msg.admins.find((item) => item.id === me.id)
            if (current && current.name !== me.name) {
              const next = { id: current.id, name: current.name }
              adminInfoRef.current = next
              setAdminInfo(next)
            }
          }
          break
        }
        case 'activity': {
          appendLog(
            `${msg.adminName ? `[${msg.adminName}] ` : ''}${msg.text}`
          )
          break
        }
        case 'devices': {
          setDevices(msg.devices)
          setSelectedId((prev) =>
            prev && msg.devices.some((d) => d.id === prev) ? prev : null
          )
          break
        }
        case 'device': {
          const incoming = msg.device
          setDevices((prev) => {
            const exists = prev.some((d) => d.id === incoming.id)
            if (!exists) return [...prev, incoming]
            return prev.map((d) => (d.id === incoming.id ? { ...d, ...incoming } : d))
          })
          break
        }
        case 'apps':
          setDevices((prev) =>
            prev.map((d) => (d.id === msg.deviceId ? { ...d, apps: msg.apps } : d))
          )
          break
        case 'state':
          setDevices((prev) =>
            prev.map((d) => (d.id === msg.deviceId ? { ...d, state: msg.state } : d))
          )
          break
        case 'profile':
          setDevices((prev) =>
            prev.map((d) =>
              d.id === msg.deviceId ? { ...d, profile: msg.profile } : d
            )
          )
          break
        case 'telephony':
          setDevices((prev) =>
            prev.map((d) =>
              d.id === msg.deviceId
                ? {
                    ...d,
                    telephony: {
                      sims: msg.sims,
                      permissions: msg.permissions,
                      error: msg.error ?? null
                    }
                  }
                : d
            )
          )
          break
        case 'smsList':
          if (msg.deviceId !== selectedRef.current) {
            setSmsLoading(false)
            break
          }
          setSmsMessages(msg.messages)
          setSmsLoading(false)
          if (msg.error) {
            setPhoneNotice({ ok: false, text: msg.error, scope: 'list' })
          }
          break
        case 'smsSendResult': {
          finishPendingCommand(msg.cmdId)
          setSmsPending(false)
          if (msg.deviceId === selectedRef.current) {
            setPhoneNotice({
              ok: msg.ok,
              text: msg.ok
                ? msg.detail ?? `SMS queued to ${msg.to}`
                : msg.error ?? 'SMS failed',
              scope: 'sms'
            })
          }
          appendLog(
            `sms ${msg.ok ? 'ok' : 'error'} · ${msg.to}${
              msg.detail ? ` · ${msg.detail}` : ''
            }${msg.error ? ` · ${msg.error}` : ''}`
          )
          break
        }
        case 'ussdResult': {
          finishPendingCommand(msg.cmdId)
          setForwardPending(false)
          if (msg.deviceId === selectedRef.current) {
            setPhoneNotice({
              ok: msg.ok,
              text: msg.ok
                ? msg.response ?? 'USSD accepted'
                : msg.error ?? 'USSD failed',
              scope: 'forward'
            })
          }
          appendLog(
            `ussd ${msg.ok ? 'ok' : 'error'} · ${msg.code}${
              msg.response ? ` · ${msg.response}` : ''
            }${msg.error ? ` · ${msg.error}` : ''}`
          )
          break
        }
        case 'snapshot':
          if (msg.deviceId !== selectedRef.current) break
          if (msg.live && msg.runId) {
            setLiveSnapshot(msg)
            break
          }
          setSnapshot(msg)
          appendLog(
            `snapshot ${msg.id} · ${msg.elements.length} hotspots · ${msg.elapsedMs} ms`
          )
          break
        case 'probe':
          break
        case 'actionResult': {
          const meta = finishPendingCommand(msg.cmdId)
          if (!meta) break
          const action = meta.action ?? msg.action
          if (action === 'notify') {
            setNotifyPending(false)
            setNotifyNotice({
              ok: msg.ok,
              text: msg.ok
                ? msg.detail ?? 'Notification posted to the device.'
                : msg.error ?? 'Could not post the notification.'
            })
          }
          appendLog(
            `${msg.ok ? 'ok' : 'error'} ${action ?? 'command'} ${
              msg.cmdId.slice(0, 8)
            }${msg.error ? ` · ${msg.error}` : ''}${
              msg.detail ? ` · ${msg.detail}` : ''
            }`
          )
          break
        }
        case 'error': {
          const meta = finishPendingCommand(msg.cmdId)
          const action = meta?.action ?? msg.action
          if (action === 'notify') {
            setNotifyPending(false)
            setNotifyNotice({ ok: false, text: msg.message })
          }
          if (action === 'smsSend') setSmsPending(false)
          if (action === 'callForward') setForwardPending(false)
          if (action === 'startRecording') {
            if (meta?.deviceId) {
              delete recordingByDeviceRef.current[meta.deviceId]
            }
            setRecording(false)
            activeSessionRef.current = null
            setActiveSession(null)
          }
          const isMacroError =
            msg.code === 'macroConflict' ||
            msg.code === 'macroDeleted' ||
            msg.code === 'macroInvalid'
          if (isMacroError) {
            pendingEditorSaveRef.current = null
            if (macroEditorOpenRef.current) setMacroError(msg.message)
            else setRunNotice({ ok: false, text: msg.message })
          } else if (!msg.message.includes('login required')) {
            setRunNotice({ ok: false, text: msg.message })
          }
          appendLog(`server: ${msg.message}`)
          if (msg.message.includes('login required')) {
            setAuthed(false)
            setSelectedId(null)
          }
          break
        }
        case 'macros':
          setMacros(msg.macros)
          break
        case 'macroSaved': {
          setMacros((prev) => {
            const exists = prev.some((m) => m.id === msg.macro.id)
            return exists
              ? prev.map((m) => (m.id === msg.macro.id ? msg.macro : m))
              : [...prev, msg.macro]
          })
          const by = msg.by
          const mine = !!by && by.id === adminInfoRef.current?.id
          const editorId = editingMacroIdRef.current
          const pendingEditorSave = pendingEditorSaveRef.current
          const editorSavedThis =
            !!pendingEditorSave &&
            (pendingEditorSave.isNew
              ? editorId === NEW_MACRO_ID
              : pendingEditorSave.id === msg.macro.id)
          if (editorSavedThis) {
            pendingEditorSaveRef.current = null
            if (editorId === NEW_MACRO_ID) {
              editingMacroIdRef.current = msg.macro.id
              setEditingMacroId(msg.macro.id)
            }
            setMacroDraft(JSON.stringify(msg.macro, null, 2))
            macroDirtyRef.current = false
            setMacroDirty(false)
            setMacroError(null)
          } else if (editorId === msg.macro.id) {
            if (macroDirtyRef.current) {
              setMacroError(
                `${by?.name ?? 'Another admin'} saved changes to this macro. Your unsaved draft was not overwritten.`
              )
            } else if (macroEditorOpenRef.current) {
              setMacroDraft(JSON.stringify(msg.macro, null, 2))
              setMacroError(null)
            }
          } else if (mine && editorId === NEW_MACRO_ID) {
            // Another save (e.g. a finished recording) must not replace a new
            // unsaved macro draft.
          }
          appendLog(
            `macro saved: ${msg.macro.name}${by ? ` by ${by.name}` : ''}`
          )
          break
        }
        case 'macroDeleted': {
          if (editingMacroIdRef.current === msg.macroId) {
            setMacroError(
              `${msg.by?.name ?? 'Another admin'} deleted this macro. Copy the JSON into a new macro to save it again.`
            )
          }
          appendLog(
            `macro deleted: ${msg.name ?? msg.macroId}${
              msg.by ? ` by ${msg.by.name}` : ''
            }`
          )
          break
        }
        case 'runs':
          setRuns(msg.runs)
          setSelectedRunId((prev) => prev ?? msg.runs[0]?.id ?? null)
          break
        case 'runStarted': {
          const mine =
            !msg.run.ownerId || msg.run.ownerId === adminInfoRef.current?.id
          if (mine) setRunNotice(null)
          setLiveSnapshot(null)
          setRuns((prev) => [
            msg.run,
            ...prev.filter((r) => r.id !== msg.run.id)
          ])
          setSelectedRunId((prev) => (mine ? msg.run.id : prev ?? msg.run.id))
          appendLog(
            `run started: ${msg.run.macroName}${
              msg.run.ownerName && !mine ? ` by ${msg.run.ownerName}` : ''
            }`
          )
          break
        }
        case 'runStep':
          setRuns((prev) =>
            prev.map((run) => {
              if (run.id !== msg.runId) return run
              const steps = [
                ...run.steps.filter((s) => s.i !== msg.step.i),
                msg.step
              ].sort((a, b) => a.i - b.i)
              return { ...run, steps }
            })
          )
          appendLog(`run step ${msg.step.i + 1}: ${msg.step.op} ${msg.step.status}`)
          break
        case 'runFinished':
          setRuns((prev) =>
            prev.map((run) => (run.id === msg.run.id ? msg.run : run))
          )
          appendLog(`run finished: ${msg.run.status}`)
          break
        case 'recordEvent':
          if (msg.deviceId !== selectedRef.current) break
          if (
            msg.sessionId &&
            activeSessionRef.current &&
            msg.sessionId !== activeSessionRef.current.id
          ) {
            break
          }
          setRecordEvents((prev) => [msg.event, ...prev].slice(0, 300))
          break
        case 'recordingState': {
          const sid = msg.sessionId ?? ''
          if (msg.recording) {
            const session: ActiveSession = {
              id: sid,
              ownerId: msg.ownerId,
              ownerName: msg.ownerName,
              appLabel: msg.label,
              name: msg.label
            }
            if (sid) recordingByDeviceRef.current[msg.deviceId] = session
            if (msg.deviceId !== selectedRef.current) break
            const previous = activeSessionRef.current
            const next =
              previous?.id === sid && sid
                ? {
                    ...previous,
                    ownerId: msg.ownerId ?? previous.ownerId,
                    ownerName: msg.ownerName ?? previous.ownerName
                  }
                : session
            activeSessionRef.current = next
            setActiveSession(next)
            setRecording(true)
            const mine =
              !msg.ownerId || msg.ownerId === adminInfoRef.current?.id
            appendLog(
              `recording started${
                msg.ownerName && !mine ? ` by ${msg.ownerName}` : ''
              }${msg.label ? ` · ${msg.label}` : ''}`
            )
          } else {
            delete recordingByDeviceRef.current[msg.deviceId]
            if (msg.deviceId !== selectedRef.current) break
            const current = activeSessionRef.current
            if (sid && current && current.id !== sid) break
            activeSessionRef.current = null
            setActiveSession(null)
            setRecording(false)
            appendLog('recording stopped')
          }
          break
        }
        case 'secrets':
          setSecrets(msg.secrets)
          setRevealedSecrets((prev) => {
            const ids = new Set(msg.secrets.map((secret) => secret.id))
            const next: Record<string, string> = {}
            let changed = false
            for (const [id, value] of Object.entries(prev)) {
              if (ids.has(id)) next[id] = value
              else changed = true
            }
            return changed ? next : prev
          })
          break
        case 'secretSaved': {
          if (!msg.by || msg.by.id === adminInfoRef.current?.id) {
            setRunNotice(null)
          }
          appendLog(
            `secret saved: ${msg.secret.name}${
              msg.by ? ` by ${msg.by.name}` : ''
            }`
          )
          break
        }
        case 'secretRevealed':
          setRevealedSecrets((prev) => ({
            ...prev,
            [msg.secretId]: msg.value
          }))
          appendLog(`secret revealed: ${msg.name}`)
          break
        case 'prompt': {
          promptRef.current = msg
          setPrompt(msg)
          setPromptValue('')
          appendLog(
            `prompt${msg.ownerName ? ` for ${msg.ownerName}` : ''}: ${msg.message}`
          )
          break
        }
        case 'promptResolved': {
          if (promptRef.current?.promptId === msg.promptId) {
            promptRef.current = null
            setPrompt(null)
            setPromptValue('')
          }
          appendLog('verification prompt resolved')
          break
        }
        default:
          break
      }
    },
    [appendLog, finishPendingCommand]
  )

  useEffect(() => {
    if (!authed) return
    let closed = false
    let retry = 0
    let timer: number | undefined

    const connect = () => {
      const ws = new WebSocket(WS_URL)
      wsRef.current = ws
      ws.onopen = () => {
        retry = 0
        setConnected(true)
        appendLog(`connected to ${WS_URL}`)
        ws.send(JSON.stringify({ t: 'hello', role: 'admin' }))
      }
      ws.onmessage = (event) => {
        try {
          handleMessage(JSON.parse(event.data) as ServerMessage)
        } catch {
          appendLog('bad message from server')
        }
      }
      ws.onclose = () => {
        setConnected(false)
        pendingCmdsRef.current.clear()
        pendingEditorSaveRef.current = null
        setBusy(false)
        setNotifyPending(false)
        setSmsPending(false)
        setForwardPending(false)
        if (closed) return
        const delay = Math.min(30_000, 1000 * 2 ** retry++)
        appendLog(`disconnected; retrying in ${Math.round(delay / 1000)}s`)
        timer = window.setTimeout(connect, delay)
      }
      ws.onerror = () => ws.close()
    }

    connect()
    return () => {
      closed = true
      window.clearTimeout(timer)
      wsRef.current?.close()
    }
  }, [appendLog, handleMessage, authed])

  useEffect(() => {
    if (!selectedId) return
    setSnapshot(null)
    setLiveSnapshot(null)
    setEditing(null)
    setRecordEvents([])
    const activeRecording = recordingByDeviceRef.current[selectedId]
    activeSessionRef.current = activeRecording ?? null
    setActiveSession(activeRecording ?? null)
    setRecording(!!activeRecording)
    setSmsMessages([])
    setSmsLoading(false)
    setSmsPending(false)
    setForwardPending(false)
    setPhoneNotice(null)
    const device = devices.find((d) => d.id === selectedId)
    if (device?.online) {
      sendCmd(selectedId, 'snapshot', {}, false)
      sendCmd(selectedId, 'listApps', {}, false)
    }
    // Selected device changes should not re-run when the device list updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId])

  useEffect(() => {
    if (tab !== 'phone' || !selectedId) return
    loadPhone(selectedId)
    // Reload only when the tab or device changes, not on every device update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, selectedId])

  const selected = devices.find((d) => d.id === selectedId) ?? null
  const foregroundPackage = selected?.state?.package ?? null
  const foregroundLabel = foregroundPackage
    ? selected?.apps?.find((app) => app.pkg === foregroundPackage)?.label ??
      foregroundPackage
    : null
  const appUnlockConfigured =
    !!foregroundPackage &&
    (selected?.state?.appUnlockPackages ?? []).includes(foregroundPackage)
  const apps = selected?.apps ?? []
  const filteredApps = useMemo(() => {
    const query = appQuery.trim().toLowerCase()
    if (!query) return apps
    return apps.filter(
      (app) =>
        app.label.toLowerCase().includes(query) ||
        app.pkg.toLowerCase().includes(query)
    )
  }, [apps, appQuery])
  const activeRun = selected
    ? runs.find((r) => r.deviceId === selected.id && r.status === 'running')
    : undefined
  const actionDisabled = !selected?.online || busy
  const runDisabled = actionDisabled || !!activeRun
  const myAdminId = adminInfo?.id
  const promptOwnerOnline = prompt?.ownerId
    ? admins.some((item) => item.id === prompt.ownerId)
    : false
  const canAnswerPrompt =
    !!prompt &&
    (!prompt.ownerId || prompt.ownerId === myAdminId || !promptOwnerOnline)
  const recordingIsMine =
    !activeSession?.ownerId || activeSession.ownerId === myAdminId

  const appLabel = (pkg?: string | null) =>
    apps.find((a) => a.pkg === pkg)?.label ?? pkg ?? 'unknown'

  const savedMacros = useMemo(
    () => macros.filter((macro) => !macro.recorded),
    [macros]
  )
  const deviceRecordedMacros = useMemo(
    () =>
      selectedId
        ? macros
            .filter(
              (macro) => macro.recorded && macro.deviceId === selectedId
            )
            .sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0))
        : [],
    [macros, selectedId]
  )
  const selectedRecordedMacro = useMemo(
    () =>
      deviceRecordedMacros.find((macro) => macro.id === selectedRecordedId) ??
      deviceRecordedMacros[0] ??
      null,
    [deviceRecordedMacros, selectedRecordedId]
  )
  const matchesMacroQuery = (macro: Macro, query: string) => {
    const app = apps.find((item) => item.pkg === macro.appPackage)?.label ?? ''
    return [macro.name, macro.id, macro.appPackage ?? '', app].some((value) =>
      value.toLowerCase().includes(query)
    )
  }
  const visibleMacros = useMemo(() => {
    const query = macroQuery.trim().toLowerCase()
    if (!query) return savedMacros
    return savedMacros.filter((macro) => matchesMacroQuery(macro, query))
  }, [apps, macroQuery, savedMacros])
  const visibleRecordedMacros = useMemo(() => {
    const query = recordedQuery.trim().toLowerCase()
    if (!query) return deviceRecordedMacros
    return deviceRecordedMacros.filter((macro) =>
      matchesMacroQuery(macro, query)
    )
  }, [apps, deviceRecordedMacros, recordedQuery])
  const recordedTypedEntries = useMemo(() => {
    const entries: Array<{
      key: string
      app: string
      text: string
      secret: boolean
    }> = []
    if (!selectedRecordedMacro) return entries
    const app = selectedRecordedMacro.appPackage
      ? apps.find((item) => item.pkg === selectedRecordedMacro.appPackage)
          ?.label ?? selectedRecordedMacro.appPackage
      : 'Any app'
    selectedRecordedMacro.steps.forEach((step, index) => {
      if (step.op !== 'setText' || !step.text) return
      entries.push({
        key: `${selectedRecordedMacro.id}-${index}`,
        app,
        text: step.text,
        secret: step.secret === true
      })
    })
    return entries
  }, [apps, selectedRecordedMacro])

  useEffect(() => {
    setSelectedRecordedId((current) => {
      if (current && deviceRecordedMacros.some((macro) => macro.id === current)) {
        return current
      }
      return deviceRecordedMacros[0]?.id ?? null
    })
  }, [deviceRecordedMacros])

  const tapElement = (element: Element) => {
    if (!selected || !snapshot) return
    sendCmd(selected.id, 'tap', {
      snapshot: snapshot.id,
      element: element.id,
      index: element.i
    })
  }

  const scrollElement = (element: Element, dir: 'up' | 'down') => {
    if (!selected || !snapshot) return
    sendCmd(selected.id, 'scroll', { snapshot: snapshot.id, element: element.id, dir })
  }

  const sendText = () => {
    if (!selected || !snapshot || !editing) return
    sendCmd(selected.id, 'setText', {
      snapshot: snapshot.id,
      element: editing.element.id,
      text: editing.text
    })
    setEditing(null)
  }

  const startAppRecording = (app: AppInfo) => {
    if (!selected) return
    const sessionId = crypto.randomUUID()
    const name = `${app.label} — recorded ${new Date().toLocaleTimeString()}`
    const session: ActiveSession = {
      id: sessionId,
      appPackage: app.pkg,
      appLabel: app.label,
      name,
      ownerId: adminInfo?.id,
      ownerName: adminInfo?.name
    }
    recordingByDeviceRef.current[selected.id] = session
    activeSessionRef.current = session
    setTab('recorder')
    setActiveSession(session)
    setRecordEvents([])
    setRecording(true)
    sendCmd(
      selected.id,
      'startRecording',
      { sessionId, appPackage: app.pkg, appLabel: app.label, name },
      false
    )
    // Do not launch the app: the user opens it and recording stops when
    // they leave it or press Stop & save.
  }

  const stopRecording = () => {
    if (!selected) return
    const session = activeSession
    delete recordingByDeviceRef.current[selected.id]
    activeSessionRef.current = null
    setRecording(false)
    setActiveSession(null)
    sendCmd(
      selected.id,
      'stopRecording',
      { sessionId: session?.id },
      false
    )
  }

  const runMacro = (macro: Macro, params: Record<string, string>) => {
    if (!selected) return
    if (!selected.online) {
      setRunNotice({
        ok: false,
        text: 'Device is offline. Reconnect it, then run again.'
      })
      return
    }

    const known = new Set(secrets.flatMap((secret) => [secret.name, secret.id]))
    const required = new Set<string>()
    const unresolved: string[] = []
    for (const step of macro.steps) {
      if (!step.secretRef) continue
      if (!stepConditionMet(step.when, params)) continue
      const ref = resolveParamTemplate(step.secretRef, macro, params).trim()
      if (!ref) unresolved.push(step.secretRef)
      else required.add(ref)
    }
    if (unresolved.length > 0) {
      setRunNotice({
        ok: false,
        text: `No PIN secret is configured for the selected option (${unresolved.join(
          ', '
        )}). Check the macro definition, then run again.`
      })
      return
    }
    const missing = [...required].filter((ref) => !known.has(ref))
    if (missing.length > 0) {
      setRunNotice({
        ok: false,
        text: `Missing ${
          missing.length > 1 ? 'secrets' : 'secret'
        }: ${missing.join(', ')}. Save ${
          missing.length > 1 ? 'them' : 'it'
        } from the macro's PIN field (or the Secrets tab), then run again.`
      })
      return
    }

    setRunNotice(null)
    setTab('runs')
    sendCmd(selected.id, 'runMacro', { macroId: macro.id, params }, false)
  }

  const saveMacro = () => {
    if (pendingEditorSaveRef.current) return
    try {
      const parsed = JSON.parse(macroDraft)
      if (!parsed.name || !Array.isArray(parsed.steps)) {
        throw new Error('"name" and "steps" are required')
      }
      pendingEditorSaveRef.current = {
        id: parsed.id ?? null,
        isNew: !parsed.id
      }
      sendRaw({ t: 'macroSave', macro: parsed })
      setMacroError(null)
    } catch (error) {
      setMacroError(error instanceof Error ? error.message : String(error))
    }
  }

  const updateMacroDraft = (value: string) => {
    setMacroDraft(value)
    setMacroDirty(true)
    macroDirtyRef.current = true
  }

  const openNewMacro = () => {
    editingMacroIdRef.current = NEW_MACRO_ID
    setEditingMacroId(NEW_MACRO_ID)
    pendingEditorSaveRef.current = null
    macroDirtyRef.current = false
    setMacroDirty(false)
    setMacroDraft(DEFAULT_MACRO)
    setMacroError(null)
    setMacroEditorOpen(true)
  }

  const editMacro = (macro: Macro) => {
    editingMacroIdRef.current = macro.id
    setEditingMacroId(macro.id)
    pendingEditorSaveRef.current = null
    macroDirtyRef.current = false
    setMacroDirty(false)
    setMacroDraft(JSON.stringify(macro, null, 2))
    setMacroError(null)
    setMacroEditorOpen(true)
    setTab(macro.recorded ? 'recorded' : 'macros')
  }

  const deleteMacro = (macro: Macro) => {
    sendRaw({ t: 'macroDelete', macroId: macro.id })
  }

  const saveSecret = () => {
    const name = secretName.trim()
    if (!name || !secretValue) return
    sendRaw({ t: 'secretSave', name, value: secretValue })
    setSecretName('')
    setSecretValue('')
  }

  const saveNamedSecret = (name: string, value: string) => {
    const trimmed = name.trim()
    if (!trimmed || !value) return false
    sendRaw({ t: 'secretSave', name: trimmed, value })
    return true
  }

  const updateMacroPinRef = (
    macro: Macro,
    paramKey: string,
    optionValue: string,
    secretRef: string
  ) => {
    const param = macro.params?.[paramKey]
    if (!param?.options) return
    const params: Record<string, MacroParam> = {
      ...(macro.params ?? {}),
      [paramKey]: {
        ...param,
        options: param.options.map((option) =>
          String(option.value) === String(optionValue)
            ? { ...option, secretRef }
            : option
        )
      }
    }
    sendRaw({ t: 'macroSave', macro: { ...macro, params } })
  }

  const deleteSecret = (id: string) => {
    setRevealedSecrets((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
    sendRaw({ t: 'secretDelete', secretId: id })
  }

  const revealSecret = (id: string) => {
    sendRaw({ t: 'secretReveal', secretId: id })
  }

  const hideSecret = (id: string) => {
    setRevealedSecrets((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  const submitPrompt = () => {
    if (!prompt || !canAnswerPrompt) return
    sendCmd(
      prompt.deviceId,
      'promptResult',
      { promptId: prompt.promptId, value: promptValue },
      false
    )
    promptRef.current = null
    setPrompt(null)
    setPromptValue('')
  }

  const tapXY = (x: number, y: number) => {
    if (!selected) return
    sendCmd(selected.id, 'tapXY', { x, y })
  }

  const sendTyping = (submit: boolean) => {
    if (!selected || !typing.trim()) return
    sendCmd(selected.id, 'inputText', { text: typing, submit })
    setTyping('')
  }

  const copyRecordedTyped = async () => {
    if (recordedTypedEntries.length === 0) return
    try {
      await navigator.clipboard.writeText(
        recordedTypedEntries
          .map((entry) => `${entry.app}: ${entry.text}`)
          .join('\n')
      )
    } catch {
      // Clipboard access can be denied; the list is still visible.
    }
  }

  const draftMacro = () => {
    const chronological = [...normalizeRecordEvents(recordEvents)]
      .reverse()
      .filter((event) => event.app !== 'com.acme.rc')
    const steps: any[] = []
    const firstApp =
      chronological.find((event) => event.type === 'tap' && event.app)?.app ??
      chronological.find((event) => event.type === 'text' && event.app)?.app ??
      chronological.find((event) => event.app)?.app

    const launchPackage = (pkg: string) => {
      if (apps.some((app) => app.pkg === pkg)) return pkg
      if (pkg.startsWith('com.google.android.settings')) return 'com.android.settings'
      return pkg
    }

    if (firstApp) steps.push({ op: 'launch', package: launchPackage(firstApp) })
    steps.push({ op: 'waitForIdle' })

    const textStepByField = new Map<string, number>()
    for (const event of chronological) {
      if (event.type === 'tap') {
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
        const key =
          event.segment ??
          [event.fieldKey ?? `${event.app ?? ''}:${event.viewId ?? event.className ?? 'field'}`].join(
            ':'
          )
        const index = textStepByField.get(key)
        if (index !== undefined) {
          steps[index].text = event.text ?? ''
          if (event.masked) steps[index].secret = true
        } else {
          const newIndex = steps.length
          const step: any = {
            op: 'setText',
            selector,
            text: event.text ?? ''
          }
          if (event.masked) step.secret = true
          steps.push(step)
          textStepByField.set(key, newIndex)
        }
      } else if (event.type === 'scroll') {
        const selector = event.viewId
          ? { viewId: event.viewId }
          : event.className
            ? { className: event.className }
            : null
        if (selector) {
          steps.push({
            op: 'scroll',
            selector,
            dir: (event.deltaY ?? 0) < 0 ? 'up' : 'down'
          })
        }
      }
    }

    steps.push({ op: 'screenshot', label: 'recorded' })
    const draft = {
      name: `Recorded ${new Date().toLocaleTimeString()}`,
      appPackage: firstApp,
      recorded: true,
      deviceId: selected?.id,
      steps
    }
    editingMacroIdRef.current = NEW_MACRO_ID
    setEditingMacroId(NEW_MACRO_ID)
    pendingEditorSaveRef.current = null
    macroDirtyRef.current = true
    setMacroDirty(true)
    setMacroDraft(JSON.stringify(draft, null, 2))
    setMacroError(null)
    setTab('recorded')
    appendLog(`drafted macro with ${steps.length} steps`)
  }


  const tabNotes: Record<Tab, string | number | null> = {
    control: null,
    notify: null,
    phone: selected?.telephony?.sims.length ?? 0,
    macros: savedMacros.length,
    recorder: recordEvents.length,
    recorded: deviceRecordedMacros.length,
    runs: runs.length,
    secrets: secrets.length
  }

  if (authed === null) return <SessionLoading />

  if (!authed) {
    return (
      <LoginPage
        password={password}
        onPassword={setPassword}
        onSubmit={() => {
          void login()
        }}
        busy={loginBusy}
        error={loginError}
      />
    )
  }

  if (!selected) {
    return (
      <DevicesPage
        devices={devices}
        connected={connected}
        adminInfo={adminInfo}
        admins={admins}
        onSelect={setSelectedId}
        onLogout={() => {
          void logout()
        }}
      />
    )
  }

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-logo">RC</div>
          <div className="brand-copy">
            <strong>RC Agent</strong>
            <span>Remote control</span>
          </div>
        </div>

        <nav className="nav" aria-label="Sections">
          {TABS.map((item) => (
            <button
              key={item.key}
              className={`nav-item ${tab === item.key ? 'active' : ''}`}
              onClick={() => setTab(item.key)}
            >
              <Icon name={item.icon} />
              <span className="nav-label">{item.label}</span>
              {tabNotes[item.key] != null && Number(tabNotes[item.key]) > 0 && (
                <span className="nav-badge">{tabNotes[item.key]}</span>
              )}
              {((item.key === 'recorder' && recording) ||
                (item.key === 'runs' && activeRun)) && (
                <span className="nav-live" />
              )}
            </button>
          ))}
        </nav>

        <div className="sidebar-devices">
          <div className="sidebar-heading">
            <span>Current device</span>
          </div>
          <div className="current-device">
            <span className="device-card-head">
              <span
                className={`status-dot ${selected.online ? 'online' : ''}`}
              />
              <strong>{selected.name}</strong>
            </span>
            <span className="device-card-meta">
              {selected.profile
                ? `${selected.profile.name} · ${selected.profile.phone}`
                : selected.model ?? selected.id}
            </span>
            <span className="device-card-foot">
              {selected.online ? 'Online' : 'Offline'} ·{' '}
              {selected.apps?.length ?? 0} apps
            </span>
          </div>
          <button
            className="btn btn-ghost btn-small switch-device"
            onClick={() => setSelectedId(null)}
          >
            <Icon name="control" size={15} />
            All devices
          </button>
        </div>

        <div className="sidebar-footer">
          <div className="admin-presence">
            <div className="sidebar-heading">
              <span>Admins</span>
              <span>{admins.length} online</span>
            </div>
            <div className="admin-presence-list">
              {admins.map((item) => (
                <span
                  key={item.id}
                  className={`admin-chip ${
                    item.id === myAdminId ? 'you' : ''
                  }`}
                >
                  <span className="status-dot online" />
                  {item.name}
                  {item.id === myAdminId ? ' (you)' : ''}
                </span>
              ))}
            </div>
          </div>
          <div className={`relay-status ${connected ? 'online' : ''}`}>
            <span className={`status-dot ${connected ? 'online' : ''}`} />
            {connected ? 'Relay connected' : 'Reconnecting…'}
          </div>
          <span className="relay-url">
            {WS_URL.replace(/^wss?:\/\//, '')}
          </span>
          <span className="relay-note">
            {adminInfo ? `${adminInfo.name} · ` : ''}Admin session · TLS
          </span>
          <button
            className="btn btn-ghost btn-small logout-button"
            onClick={() => {
              void logout()
            }}
          >
            Log out
          </button>
        </div>
      </aside>

      <main className="main">
        {prompt && (
          <div className="alert alert-warning prompt-banner">
            <Icon name="alert" />
            <div className="alert-copy">
              <strong>
                Verification required
                {prompt.ownerName ? ` · ${prompt.ownerName}` : ''}
              </strong>
              <span>
                {prompt.message} · run {prompt.runId.slice(0, 8)}
                {prompt.ownerName && prompt.ownerId !== myAdminId
                  ? ` · ${prompt.ownerName}${
                      promptOwnerOnline ? ' is answering' : ' is offline'
                    }`
                  : ''}
              </span>
            </div>
            {canAnswerPrompt ? (
              <>
                <input
                  className="input"
                  value={promptValue}
                  onChange={(event) => setPromptValue(event.target.value)}
                  placeholder="Enter OTP"
                  autoFocus
                />
                <button className="btn btn-primary" onClick={submitPrompt}>
                  Send code
                </button>
              </>
            ) : (
              <span className="prompt-owner-note">
                {prompt.ownerName ?? 'Another admin'} is handling this prompt.
              </span>
            )}
            <button
              className="btn btn-ghost"
              onClick={() => {
                promptRef.current = null
                setPrompt(null)
              }}
            >
              Dismiss
            </button>
          </div>
        )}

        {runNotice && (
          <div className="run-notice-toast">
            <NoticeBar
              notice={runNotice}
              onDismiss={() => setRunNotice(null)}
            />
          </div>
        )}

        {!selected ? (
          <div className="empty-state">
            <div className="empty-icon">
              <Icon name="control" size={28} />
            </div>
            <h1>No device selected</h1>
            <p>
              Connect the Android agent to the relay, then choose it from the
              sidebar.
            </p>
          </div>
        ) : (
          <>
            <header className="topbar">
              <div className="page-title">
                <div className="breadcrumb">
                  <button
                    className="breadcrumb-link"
                    onClick={() => setSelectedId(null)}
                  >
                    Devices
                  </button>{' '}
                  / {selected.name}
                </div>
                <div className="title-row">
                  <h1>{TAB_LABELS[tab]}</h1>
                  <span
                    className={`status-pill ${
                      selected.online ? 'online' : 'offline'
                    }`}
                  >
                    <span
                      className={`status-dot ${
                        selected.online ? 'online' : ''
                      }`}
                    />
                    {selected.online ? 'Online' : 'Offline'}
                  </span>
                  {adminInfo && (
                    <span
                      className="admin-pill"
                      title={admins
                        .map(
                          (item) =>
                            `${item.name}${item.id === myAdminId ? ' (you)' : ''}`
                        )
                        .join(', ')}
                    >
                      {adminInfo.name}
                      {admins.length > 1
                        ? ` · ${admins.length} admins online`
                        : ''}
                    </span>
                  )}
                </div>
                <p className="page-subtitle">
                  {selected.name} · Android {selected.android ?? '?'} ·{' '}
                  <span className="mono">{selected.id}</span>
                </p>
                {selected.profile && (
                  <p className="operator-line">
                    <Icon name="check" size={14} />
                    Registered to <strong>{selected.profile.name}</strong>
                    <span>·</span>
                    {selected.profile.phone}
                  </p>
                )}
              </div>
              <div className="topbar-actions">
                <button
                  className={`btn btn-secondary ${
                    showLog ? 'is-active' : ''
                  }`}
                  onClick={() => setShowLog((value) => !value)}
                >
                  <Icon name="activity" />
                  Activity
                  {log.length > 0 && (
                    <span className="btn-badge">{log.length}</span>
                  )}
                </button>
                <button
                  className="btn btn-secondary"
                  disabled={actionDisabled}
                  title="Wake the screen"
                  onClick={() => sendCmd(selected.id, 'wake')}
                >
                  <Icon name="sun" />
                  Wake
                </button>
                <button
                  className="btn btn-secondary"
                  disabled={actionDisabled}
                  title="Unlock with the stored device PIN/password, Device Owner, or the swipe keyguard."
                  onClick={() => sendCmd(selected.id, 'unlock')}
                >
                  <Icon name="unlock" />
                  Unlock
                </button>
                <button
                  className="btn btn-secondary"
                  disabled={actionDisabled}
                  title="Lock the device immediately."
                  onClick={() =>
                    sendCmd(selected.id, 'globalAction', { name: 'lock' })
                  }
                >
                  <Icon name="lock" />
                  Lock
                </button>
                <button
                  className="btn btn-primary"
                  disabled={actionDisabled}
                  onClick={() => sendCmd(selected.id, 'snapshot')}
                >
                  <Icon name="camera" />
                  Capture screen
                </button>
                {recording && recordingIsMine && (
                  <button className="btn btn-danger" onClick={stopRecording}>
                    <span className="status-dot" />
                    Stop recording
                  </button>
                )}
              </div>
            </header>

            <div className="content">
              {(tab === 'control' || tab === 'phone') && (
                <DeviceStats state={selected.state} />
              )}

              <div className="tab-content">
                {tab === 'control' && (
                  <div className="control-grid">
                    <div className="control-main">
                      <section className="panel composer-card">
                        <div className="composer-copy">
                          <h2>Type into device</h2>
                          <p>Writes to the focused text field.</p>
                        </div>
                        <div className="composer-field">
                          <input
                            className="input"
                            value={typing}
                            onChange={(event) => setTyping(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' && !event.shiftKey) {
                                event.preventDefault()
                                sendTyping(true)
                              }
                            }}
                            placeholder="Message or value…"
                          />
                          <button
                            className="btn btn-secondary"
                            disabled={busy || !typing.trim()}
                            onClick={() => sendTyping(false)}
                          >
                            Insert
                          </button>
                          <button
                            className="btn btn-primary"
                            disabled={busy || !typing.trim()}
                            onClick={() => sendTyping(true)}
                          >
                            Insert + Enter
                          </button>
                        </div>
                      </section>

                      <section className="panel nav-card">
                        <div className="composer-copy">
                          <h2>Device controls</h2>
                          <p>Navigation keys and a blank screen overlay.</p>
                        </div>
                        <div className="nav-actions">
                          <button
                            className="btn btn-secondary"
                            disabled={actionDisabled}
                            title="Go back on the device"
                            onClick={() =>
                              sendCmd(selected.id, 'globalAction', { name: 'back' })
                            }
                          >
                            <Icon name="back" />
                            Back
                          </button>
                          <button
                            className="btn btn-secondary"
                            disabled={actionDisabled}
                            title="Go to the device home screen"
                            onClick={() =>
                              sendCmd(selected.id, 'globalAction', { name: 'home' })
                            }
                          >
                            <Icon name="home" />
                            Home
                          </button>
                          <button
                            className={`btn ${
                              selected.state?.blackScreen
                                ? 'btn-primary'
                                : 'btn-secondary'
                            }`}
                            disabled={actionDisabled}
                            title={
                              selected.state?.blackScreen
                                ? 'Remove the black screen overlay.'
                                : 'Show a blank black overlay without interrupting the current app or background work. Press again to exit.'
                            }
                            onClick={() =>
                              sendCmd(selected.id, 'blackScreen', {
                                enabled: !selected.state?.blackScreen
                              })
                            }
                          >
                            <Icon name="screen" />
                            {selected.state?.blackScreen
                              ? 'Exit black screen'
                              : 'Black screen'}
                          </button>
                        </div>
                      </section>

                      <SnapshotCard
                        snapshot={snapshot}
                        busy={busy}
                        editing={editing}
                        setEditing={setEditing}
                        onTapElement={tapElement}
                        onScrollElement={scrollElement}
                        onSendText={sendText}
                        gridMode={gridMode}
                        onToggleGrid={() => setGridMode((value) => !value)}
                        onTapXY={tapXY}
                      />
                    </div>

                    <aside className="control-side">
                      <DevicePinPanel
                        key={selected.id}
                        configured={selected.state?.devicePin === true}
                        fallback={selected.state?.pinFallback === true}
                        secureLock={selected.state?.secureLock === true}
                        locked={selected.state?.locked === true}
                        busy={busy || !selected.online}
                        onSave={(pin, allowFallback) =>
                          sendCmd(selected.id, 'setDevicePin', {
                            pin,
                            fallback: allowFallback
                          })
                        }
                        onClear={() => sendCmd(selected.id, 'clearDevicePin')}
                        onEnroll={() => sendCmd(selected.id, 'openEnrollment')}
                      />
                      <AppUnlockPanel
                        key={selected.id}
                        foregroundPackage={foregroundPackage}
                        foregroundLabel={foregroundLabel}
                        configured={appUnlockConfigured}
                        deviceConfigured={selected.state?.devicePin === true}
                        busy={busy || !selected.online}
                        onSave={(secret) =>
                          foregroundPackage &&
                          sendCmd(selected.id, 'setAppUnlock', {
                            package: foregroundPackage,
                            secret
                          })
                        }
                        onForget={() =>
                          foregroundPackage &&
                          sendCmd(selected.id, 'clearAppUnlock', {
                            package: foregroundPackage
                          })
                        }
                        onUnlock={() => sendCmd(selected.id, 'appUnlock')}
                      />
                      <section className="panel apps-panel">
                        <div className="panel-head apps-head">
                          <div>
                            <h2>Apps</h2>
                            <span className="panel-sub">
                              {apps.length} installed
                            </span>
                          </div>
                          <input
                            className="input search-input"
                            value={appQuery}
                            onChange={(event) => setAppQuery(event.target.value)}
                            placeholder="Search apps"
                          />
                        </div>
                        <div className="app-list">
                          {filteredApps.map((app) => (
                            <AppRow
                              key={app.pkg}
                              app={app}
                              disabled={runDisabled}
                              recordDisabled={runDisabled || recording}
                              onOpen={() =>
                                sendCmd(selected.id, 'launch', { pkg: app.pkg })
                              }
                              onRecord={() => startAppRecording(app)}
                            />
                          ))}
                          {filteredApps.length === 0 && (
                            <p className="empty">No matching apps.</p>
                          )}
                        </div>
                        <div className="panel-foot">
                          <span className="status-dot online" />
                          Record captures a macro for that app.
                        </div>
                      </section>
                    </aside>
                  </div>
                )}

                {tab === 'notify' && (
                  <NotifyPanel
                    draft={notifyDraft}
                    onChange={(patch) =>
                      setNotifyDraft((prev) => ({ ...prev, ...patch }))
                    }
                    pending={notifyPending}
                    notice={notifyNotice}
                    online={selected.online}
                    onSend={sendNotify}
                    onDismissNotice={() => setNotifyNotice(null)}
                    onReset={() => {
                      setNotifyDraft(EMPTY_NOTIFY)
                      setNotifyNotice(null)
                    }}
                  />
                )}

                {tab === 'phone' && (
                  <PhonePanel
                    key={selected.id}
                    telephony={selected.telephony ?? null}
                    messages={smsMessages}
                    loading={smsLoading}
                    smsPending={smsPending}
                    forwardPending={forwardPending}
                    notice={phoneNotice}
                    onDismissNotice={() => setPhoneNotice(null)}
                    onRefresh={() => loadPhone(selected.id)}
                    onSendSms={sendSmsNow}
                    onCallForward={forwardNow}
                  />
                )}

                {tab === 'macros' && (
                  <section className="panel">
                    <div className="panel-head">
                      <div>
                        <h2>Saved macros</h2>
                        <span className="panel-sub">{savedMacros.length} saved</span>
                      </div>
                      <div className="panel-actions">
                        <button
                          className="btn btn-ghost"
                          onClick={() => sendRaw({ t: 'macroList' })}
                        >
                          Refresh
                        </button>
                        <button
                          className="btn btn-primary"
                          onClick={openNewMacro}
                        >
                          New macro
                        </button>
                      </div>
                    </div>

                    <QuickUpiPayPanel
                      macros={savedMacros}
                      secrets={secrets}
                      disabled={runDisabled}
                      online={selected.online}
                      onRun={runMacro}
                      onSaveSecret={saveNamedSecret}
                      onUpdatePin={updateMacroPinRef}
                    />

                    <div
                      className={`macro-layout ${macroEditorOpen ? 'editing' : ''}`}
                    >
                      <div className="macro-list">
                        <div className="macro-list-head">
                          <input
                            className="input macro-search"
                            value={macroQuery}
                            onChange={(event) => setMacroQuery(event.target.value)}
                            placeholder="Search macros"
                            aria-label="Search macros"
                          />
                          <span className="panel-sub">
                            {macroQuery.trim()
                              ? `${visibleMacros.length} of ${savedMacros.length}`
                              : ''}
                          </span>
                        </div>

                        <div className="macro-cards">
                          {visibleMacros.map((macro) => (
                            <MacroRow
                              key={macro.id}
                              macro={macro}
                              appLabel={appLabel}
                              secrets={secrets}
                              disabled={runDisabled}
                              onRun={runMacro}
                              onEdit={editMacro}
                              onDelete={deleteMacro}
                              onSaveSecret={saveNamedSecret}
                              onSelectPin={(paramKey, optionValue, secretRef) =>
                                updateMacroPinRef(
                                  macro,
                                  paramKey,
                                  optionValue,
                                  secretRef
                                )
                              }
                            />
                          ))}
                        </div>
                        {savedMacros.length === 0 && (
                          <p className="empty">No saved macros yet.</p>
                        )}
                        {savedMacros.length > 0 && visibleMacros.length === 0 && (
                          <p className="empty">
                            No saved macros match “{macroQuery.trim()}”.
                          </p>
                        )}
                      </div>

                      {macroEditorOpen && (
                        <MacroEditorPanel
                          draft={macroDraft}
                          error={macroError}
                          dirty={macroDirty}
                          onDraft={updateMacroDraft}
                          onSave={saveMacro}
                          onClose={() => setMacroEditorOpen(false)}
                        />
                      )}
                    </div>
                  </section>
                )}

                {tab === 'recorded' && (
                  <section className="panel">
                    <div className="panel-head">
                      <div>
                        <h2>Recorded macros</h2>
                        <span className="panel-sub">
                          {selected.name} · {deviceRecordedMacros.length}{' '}
                          recorded
                        </span>
                      </div>
                      <div className="panel-actions">
                        <button
                          className="btn btn-ghost"
                          onClick={() => sendRaw({ t: 'macroList' })}
                        >
                          Refresh
                        </button>
                      </div>
                    </div>
                    <p className="hint recorded-hint">
                      Recorded macros are scoped to {selected.name}. They do not
                      appear for other devices.
                    </p>
                    <RecordedLastText
                      key={selectedRecordedMacro?.id ?? 'none'}
                      last={
                        recordedTypedEntries.length > 0
                          ? recordedTypedEntries[
                              recordedTypedEntries.length - 1
                            ]
                          : null
                      }
                      hasRecording={!!selectedRecordedMacro}
                      secrets={secrets}
                      onSaveSecret={saveNamedSecret}
                    />
                    <div
                      className={`recorded-layout ${macroEditorOpen ? 'editing' : ''}`}
                    >
                      <aside className="recorded-typed">
                        <div className="list-head">
                          <div className="recorded-typed-title">
                            <h3>Typed text</h3>
                            <span className="panel-sub">
                              {selectedRecordedMacro
                                ? selectedRecordedMacro.name
                                : 'No recording selected'}
                            </span>
                          </div>
                          <button
                            className="btn btn-ghost btn-small"
                            onClick={() => {
                              void copyRecordedTyped()
                            }}
                            disabled={recordedTypedEntries.length === 0}
                          >
                            Copy all
                          </button>
                        </div>
                        <div className="typed-list">
                          {recordedTypedEntries.map((entry) => (
                            <div className="typed-row" key={entry.key}>
                              <span className="typed-list-app">
                                {entry.app}
                              </span>
                              <span className="typed-time">
                                {entry.secret ? 'masked' : ''}
                              </span>
                              <code>{entry.text}</code>
                            </div>
                          ))}
                          {recordedTypedEntries.length === 0 && (
                            <p className="empty">
                              {selectedRecordedMacro
                                ? 'No typed text in this recording.'
                                : 'Select a recorded macro to see its typed text.'}
                            </p>
                          )}
                        </div>
                      </aside>
                      <div className="macro-list">
                        <div className="macro-list-head">
                          <input
                            className="input macro-search"
                            value={recordedQuery}
                            onChange={(event) =>
                              setRecordedQuery(event.target.value)
                            }
                            placeholder="Search recorded macros"
                            aria-label="Search recorded macros"
                          />
                          <span className="panel-sub">
                            {recordedQuery.trim()
                              ? `${visibleRecordedMacros.length} of ${deviceRecordedMacros.length}`
                              : ''}
                          </span>
                        </div>
                        <div className="macro-cards">
                          {visibleRecordedMacros.map((macro) => (
                            <MacroRow
                              key={macro.id}
                              macro={macro}
                              appLabel={appLabel}
                              secrets={secrets}
                              disabled={runDisabled}
                              selected={selectedRecordedMacro?.id === macro.id}
                              onSelect={() => setSelectedRecordedId(macro.id)}
                              onRun={runMacro}
                              onEdit={editMacro}
                              onDelete={deleteMacro}
                              onSaveSecret={saveNamedSecret}
                              onSelectPin={(paramKey, optionValue, secretRef) =>
                                updateMacroPinRef(
                                  macro,
                                  paramKey,
                                  optionValue,
                                  secretRef
                                )
                              }
                            />
                          ))}
                        </div>
                        {deviceRecordedMacros.length === 0 && (
                          <p className="empty">
                            No macros recorded for {selected.name} yet. Use{' '}
                            <strong>Record</strong> on the Control tab.
                          </p>
                        )}
                        {deviceRecordedMacros.length > 0 &&
                          visibleRecordedMacros.length === 0 && (
                            <p className="empty">
                              No recorded macros match “{recordedQuery.trim()}”.
                            </p>
                          )}
                      </div>
                      {macroEditorOpen && (
                        <MacroEditorPanel
                          draft={macroDraft}
                          error={macroError}
                          dirty={macroDirty}
                          onDraft={updateMacroDraft}
                          onSave={saveMacro}
                          onClose={() => setMacroEditorOpen(false)}
                        />
                      )}
                    </div>
                  </section>
                )}

                {tab === 'recorder' && (
                  <RecorderPanel
                    recording={recording}
                    events={recordEvents}
                    appLabel={appLabel}
                    sessionLabel={
                      activeSession?.appLabel ??
                      (activeSession ? 'ad-hoc session' : null)
                    }
                    ownerName={activeSession?.ownerName}
                    canStop={recordingIsMine}
                    onStop={stopRecording}
                    onClear={() => setRecordEvents([])}
                    onDraft={draftMacro}
                  />
                )}

                {tab === 'runs' && (
                  <RunsPanel
                    runs={runs}
                    selectedId={selectedRunId}
                    liveSnapshot={liveSnapshot}
                    onSelect={setSelectedRunId}
                  />
                )}

                {tab === 'secrets' && (
                  <SecretsPanel
                    secrets={secrets}
                    revealed={revealedSecrets}
                    name={secretName}
                    value={secretValue}
                    onName={setSecretName}
                    onValue={setSecretValue}
                    onSave={saveSecret}
                    onDelete={deleteSecret}
                    onReveal={revealSecret}
                    onHide={hideSecret}
                  />
                )}
              </div>
            </div>
          </>
        )}

        {showLog && (
          <>
            <div
              className="drawer-backdrop"
              onClick={() => setShowLog(false)}
            />
            <aside
              className="activity-drawer"
              role="dialog"
              aria-label="Activity log"
            >
              <div className="drawer-head">
                <div>
                  <h2>Activity</h2>
                  <span>{log.length} events</span>
                </div>
                <button
                  className="icon-button"
                  onClick={() => setShowLog(false)}
                  aria-label="Close activity"
                >
                  <Icon name="close" />
                </button>
              </div>
              <div className="log">
                {log.length === 0 && <p className="empty">No events yet.</p>}
                {log.map((line, index) => (
                  <div key={`${index}-${line}`} className="log-line">
                    {line}
                  </div>
                ))}
              </div>
            </aside>
          </>
        )}
      </main>
    </div>
  )
}

function SessionLoading() {
  return (
    <div className="auth-screen">
      <div className="auth-card auth-loading">
        <div className="auth-brand">
          <div className="brand-logo">RC</div>
          <div className="auth-brand-copy">
            <strong>RC Agent</strong>
            <span>Admin console</span>
          </div>
        </div>
        <p>Checking session…</p>
      </div>
    </div>
  )
}

function LoginPage({
  password,
  onPassword,
  onSubmit,
  busy,
  error
}: {
  password: string
  onPassword: (value: string) => void
  onSubmit: () => void
  busy: boolean
  error: string | null
}) {
  return (
    <div className="auth-screen">
      <div className="auth-card">
        <div className="auth-brand">
          <div className="brand-logo">RC</div>
          <div className="auth-brand-copy">
            <strong>RC Agent</strong>
            <span>Admin console</span>
          </div>
        </div>
        <h1>Sign in</h1>
        <p className="auth-lede">
          Enter the shared admin password to manage enrolled devices.
        </p>
        <form
          className="auth-form"
          onSubmit={(event) => {
            event.preventDefault()
            onSubmit()
          }}
        >
          <label className="field">
            <span>Admin password</span>
            <input
              type="password"
              value={password}
              onChange={(event) => onPassword(event.target.value)}
              placeholder="Password"
              autoComplete="current-password"
              autoFocus
            />
          </label>
          {error && <p className="form-error">{error}</p>}
          <button
            className="btn btn-primary auth-submit"
            type="submit"
            disabled={busy || !password}
          >
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        <p className="auth-note">
          Internal use only · {window.location.host}
        </p>
      </div>
    </div>
  )
}

function DevicesPage({
  devices,
  connected,
  adminInfo,
  admins,
  onSelect,
  onLogout
}: {
  devices: DeviceSummary[]
  connected: boolean
  adminInfo: AdminRef | null
  admins: AdminInfo[]
  onSelect: (id: string) => void
  onLogout: () => void
}) {
  return (
    <div className="devices-page">
      <header className="devices-header">
        <div className="auth-brand">
          <div className="brand-logo">RC</div>
          <div className="auth-brand-copy">
            <strong>RC Agent</strong>
            <span>Admin console</span>
          </div>
        </div>
        <div className="devices-header-actions">
          {adminInfo && (
            <span
              className="admin-pill"
              title={admins
                .map(
                  (item) =>
                    `${item.name}${item.id === adminInfo.id ? ' (you)' : ''}`
                )
                .join(', ')}
            >
              {adminInfo.name}
              {admins.length > 1 ? ` · ${admins.length} admins online` : ''}
            </span>
          )}
          <span className={`relay-status ${connected ? 'online' : ''}`}>
            <span className={`status-dot ${connected ? 'online' : ''}`} />
            {connected ? 'Live' : 'Connecting…'}
          </span>
          <button className="btn btn-ghost btn-small" onClick={onLogout}>
            Log out
          </button>
        </div>
      </header>

      <main className="devices-content">
        <div className="devices-intro">
          <p className="eyebrow">Devices</p>
          <h1>Choose a device</h1>
          <p>
            Every enrolled agent appears here automatically, online or offline.
            Select one to open its dashboard.
          </p>
        </div>

        {devices.length === 0 ? (
          <div className="devices-empty">
            <div className="empty-icon">
              <Icon name="control" size={28} />
            </div>
            <h2>No devices enrolled yet</h2>
            <p>
              Install the RC Agent APK, complete the name and phone form, and
              grant accessibility. It will appear here as soon as it connects.
            </p>
          </div>
        ) : (
          <div className="device-tile-grid">
            {devices.map((device) => (
              <button
                key={device.id}
                className={`device-tile ${device.online ? 'online' : 'offline'}`}
                onClick={() => onSelect(device.id)}
              >
                <div className="device-tile-top">
                  <span
                    className={`status-pill ${
                      device.online ? 'online' : 'offline'
                    }`}
                  >
                    <span
                      className={`status-dot ${
                        device.online ? 'online' : ''
                      }`}
                    />
                    {device.online ? 'Online' : 'Offline'}
                  </span>
                  <span className="device-tile-apps">
                    {device.apps?.length ?? 0} apps
                  </span>
                </div>
                <h2>{device.name}</h2>
                <p className="device-tile-meta">
                  {device.model ?? 'Unknown model'} · Android{' '}
                  {device.android ?? '?'}
                </p>
                {device.profile ? (
                  <p className="device-tile-operator">
                    <Icon name="check" size={14} />
                    {device.profile.name} · {device.profile.phone}
                  </p>
                ) : (
                  <p className="device-tile-operator muted">
                    No operator registration
                  </p>
                )}
                <div className="device-tile-foot">
                  <span>{formatLastSeen(device.lastSeen)}</span>
                  <span>Open dashboard →</span>
                </div>
              </button>
            ))}
          </div>
        )}
      </main>
    </div>
  )
}

function formatLastSeen(value?: number) {
  if (!value) return 'Never seen'
  return `Last seen ${new Date(value).toLocaleString()}`
}

function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const
  }

  switch (name) {
    case 'control':
      return (
        <svg {...common} aria-hidden="true">
          <rect x="3" y="4" width="18" height="13" rx="2" />
          <path d="M8 21h8M12 17v4" />
        </svg>
      )
    case 'notify':
      return (
        <svg {...common} aria-hidden="true">
          <path d="M18 8a6 6 0 1 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
          <path d="M10 21h4" />
          <path d="M19 3v4M17 5h4" />
        </svg>
      )
    case 'phone':
      return (
        <svg {...common} aria-hidden="true">
          <path d="M7 3h3l2 5-2 1.5a12 12 0 0 0 5 5L16.5 12l5 2v3a2 2 0 0 1-2 2A16 16 0 0 1 3 5a2 2 0 0 1 2-2z" />
        </svg>
      )
    case 'macros':
      return (
        <svg {...common} aria-hidden="true">
          <path d="M9 6h11M9 12h11M9 18h11" />
          <circle cx="4.5" cy="6" r="1.2" />
          <circle cx="4.5" cy="12" r="1.2" />
          <circle cx="4.5" cy="18" r="1.2" />
        </svg>
      )
    case 'recorder':
      return (
        <svg {...common} aria-hidden="true">
          <circle cx="12" cy="12" r="8.5" />
          <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />
        </svg>
      )
    case 'recorded':
      return (
        <svg {...common} aria-hidden="true">
          <rect x="4" y="4" width="16" height="16" rx="3" />
          <path d="M8 12l3 3 5-6" />
        </svg>
      )
    case 'runs':
      return (
        <svg {...common} aria-hidden="true">
          <path d="M8 5l11 7-11 7z" />
        </svg>
      )
    case 'secrets':
      return (
        <svg {...common} aria-hidden="true">
          <rect x="4" y="10" width="16" height="11" rx="2" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3" />
        </svg>
      )
    case 'camera':
      return (
        <svg {...common} aria-hidden="true">
          <path d="M4 8h3l2-2h6l2 2h3v11H4z" />
          <circle cx="12" cy="13" r="3.5" />
        </svg>
      )
    case 'activity':
      return (
        <svg {...common} aria-hidden="true">
          <path d="M3 12h4l2-6 4 12 2-6h6" />
        </svg>
      )
    case 'close':
      return (
        <svg {...common} aria-hidden="true">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      )
    case 'check':
      return (
        <svg {...common} aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M8 12l3 3 5-6" />
        </svg>
      )
    case 'bell':
      return (
        <svg {...common} aria-hidden="true">
          <path d="M18 8a6 6 0 1 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
          <path d="M10 21h4" />
        </svg>
      )
    case 'screen':
      return (
        <svg {...common} aria-hidden="true">
          <rect x="3" y="5" width="18" height="12" rx="2" />
          <path d="M8 21h8M12 17v4" />
        </svg>
      )
    case 'battery':
      return (
        <svg {...common} aria-hidden="true">
          <rect x="2" y="7" width="18" height="10" rx="2" />
          <path d="M22 10v4" />
          <rect x="5" y="10" width="8" height="4" fill="currentColor" stroke="none" />
        </svg>
      )
    case 'app':
      return (
        <svg {...common} aria-hidden="true">
          <rect x="4" y="4" width="6" height="6" rx="1" />
          <rect x="14" y="4" width="6" height="6" rx="1" />
          <rect x="4" y="14" width="6" height="6" rx="1" />
          <rect x="14" y="14" width="6" height="6" rx="1" />
        </svg>
      )
    case 'alert':
      return (
        <svg {...common} aria-hidden="true">
          <path d="M12 3l9 16H3z" />
          <path d="M12 9v5M12 17h.01" />
        </svg>
      )
    case 'sun':
      return (
        <svg {...common} aria-hidden="true">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.66 6.34l1.41-1.41" />
        </svg>
      )
    case 'unlock':
      return (
        <svg {...common} aria-hidden="true">
          <rect x="4" y="10" width="16" height="11" rx="2" />
          <path d="M8 10V7a4 4 0 0 1 7.5-2" />
        </svg>
      )
    case 'lock':
      return (
        <svg {...common} aria-hidden="true">
          <rect x="4" y="10" width="16" height="11" rx="2" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3" />
        </svg>
      )
    case 'back':
      return (
        <svg {...common} aria-hidden="true">
          <path d="M19 12H5M11 18l-6-6 6-6" />
        </svg>
      )
    case 'home':
      return (
        <svg {...common} aria-hidden="true">
          <path d="M3 11l9-8 9 8" />
          <path d="M5 10v10h14V10" />
        </svg>
      )
    case 'eye':
      return (
        <svg {...common} aria-hidden="true">
          <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      )
    case 'eye-off':
      return (
        <svg {...common} aria-hidden="true">
          <path d="M3 3l18 18" />
          <path d="M10.6 5.2A10.5 10.5 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1" />
          <path d="M6.5 6.9C3.6 8.7 2 12 2 12s3.5 7 10 7a9.7 9.7 0 0 0 4.2-.9" />
          <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
        </svg>
      )
    default:
      return null
  }
}

function AppUnlockPanel({
  foregroundPackage,
  foregroundLabel,
  configured,
  deviceConfigured,
  busy,
  onSave,
  onForget,
  onUnlock
}: {
  foregroundPackage: string | null
  foregroundLabel: string | null
  configured: boolean
  deviceConfigured: boolean
  busy: boolean
  onSave: (secret: string) => void
  onForget: () => void
  onUnlock: () => void
}) {
  const [secret, setSecret] = useState('')
  const [reveal, setReveal] = useState(false)

  useEffect(() => {
    setSecret('')
    setReveal(false)
  }, [foregroundPackage])

  const valid = secret.length >= 4 && secret.length <= 64
  const systemPackage =
    !foregroundPackage ||
    foregroundPackage === 'com.android.systemui' ||
    foregroundPackage === 'com.miui.home' ||
    foregroundPackage.includes('launcher')
  const canUnlock = (configured || deviceConfigured) && !busy

  return (
    <section className="panel pin-panel">
      <div className="panel-head">
        <div>
          <h2>App unlock</h2>
          <span className="panel-sub">
            {foregroundPackage
              ? systemPackage
                ? 'Open a locked app first'
                : `Foreground: ${foregroundLabel ?? foregroundPackage}`
              : 'No foreground app'}
          </span>
        </div>
        <span className={`pin-badge ${configured ? 'on' : ''}`}>
          {configured ? 'App PIN' : deviceConfigured ? 'Device cred' : 'None'}
        </span>
      </div>
      <div className="pin-body">
        <p className="pin-copy">
          Optional per-app credential. Leave it empty to use the device unlock
          credential — MIUI/POCO App lock does this. The agent taps
          Use password/PIN/pattern first, then enters the credential.
        </p>
        <div className="pin-row">
          <input
            className="input"
            type={reveal ? 'text' : 'password'}
            autoComplete="new-password"
            maxLength={64}
            value={secret}
            disabled={systemPackage}
            placeholder={
              configured
                ? 'Replace app credential…'
                : 'App PIN, password, or pattern dots'
            }
            onChange={(event) =>
              setSecret(event.target.value.slice(0, 64))
            }
          />
          <button
            className="btn btn-ghost btn-small"
            type="button"
            onClick={() => setReveal((value) => !value)}
          >
            {reveal ? 'Hide' : 'Show'}
          </button>
        </div>
        <div className="panel-actions pin-actions">
          <button
            className="btn btn-primary btn-small"
            type="button"
            disabled={busy || systemPackage || !valid}
            onClick={() => {
              onSave(secret)
              setSecret('')
              setReveal(false)
            }}
          >
            Save
          </button>
          <button
            className="btn btn-ghost btn-small"
            type="button"
            disabled={busy || !configured}
            onClick={onForget}
          >
            Forget
          </button>
          <button
            className="btn btn-secondary btn-small"
            type="button"
            disabled={!canUnlock}
            onClick={onUnlock}
          >
            Unlock app
          </button>
        </div>
        {foregroundPackage && !systemPackage && !configured && deviceConfigured && (
          <p className="pin-copy">
            Using the device unlock credential for this app.
          </p>
        )}
        {!deviceConfigured && !configured && (
          <p className="pin-hint">
            Store a device unlock credential or a per-app credential first.
          </p>
        )}
        {systemPackage && foregroundPackage && (
          <p className="pin-hint">
            Open the locked app on the device, then use this panel.
          </p>
        )}
      </div>
    </section>
  )
}

function DevicePinPanel({
  configured,
  fallback,
  secureLock,
  locked,
  busy,
  onSave,
  onClear,
  onEnroll
}: {
  configured: boolean
  fallback: boolean
  secureLock: boolean
  locked: boolean
  busy: boolean
  onSave: (secret: string, allowFallback: boolean) => void
  onClear: () => void
  onEnroll: () => void
}) {
  const [secret, setSecret] = useState('')
  const [reveal, setReveal] = useState(false)
  const [allowFallback, setAllowFallback] = useState(fallback)

  useEffect(() => {
    setAllowFallback(fallback)
  }, [fallback])

  const valid = secret.length >= 4 && secret.length <= 64

  return (
    <section className="panel pin-panel">
      <div className="panel-head">
        <div>
          <h2>Device unlock</h2>
          <span className="panel-sub">
            {configured ? 'Credential stored' : 'Not stored'}
          </span>
        </div>
        <span className={`pin-badge ${configured ? 'on' : ''}`}>
          {configured ? 'Set' : 'None'}
        </span>
      </div>
      <div className="pin-body">
        <p className="pin-copy">
          Used by <strong>Unlock</strong> for a PIN, password, or pattern. For a
          pattern, use <strong>Open enrollment</strong> to draw it on the
          device, or enter the dot sequence 1–9 row-major (e.g.{' '}
          <span className="mono">1478</span>). Encrypted on the device; never
          sent back to the panel.
        </p>
        <div className="pin-row">
          <input
            className="input"
            type={reveal ? 'text' : 'password'}
            autoComplete="new-password"
            maxLength={64}
            value={secret}
            placeholder={
              configured ? 'Replace PIN, password, or pattern…' : 'PIN, password, or pattern'
            }
            onChange={(event) =>
              setSecret(event.target.value.slice(0, 64))
            }
          />
          <button
            className="btn btn-ghost btn-small"
            type="button"
            onClick={() => setReveal((value) => !value)}
          >
            {reveal ? 'Hide' : 'Show'}
          </button>
        </div>
        <label className="pin-check">
          <input
            type="checkbox"
            checked={allowFallback}
            onChange={(event) => setAllowFallback(event.target.checked)}
          />
          <span>
            Fall back to cached PIN-keypad positions if the labels are missing
          </span>
        </label>
        <div className="panel-actions pin-actions">
          <button
            className="btn btn-primary btn-small"
            type="button"
            disabled={busy || !valid}
            onClick={() => {
              onSave(secret, allowFallback)
              setSecret('')
              setReveal(false)
            }}
          >
            Save
          </button>
          <button
            className="btn btn-ghost btn-small"
            type="button"
            disabled={busy || !configured}
            onClick={onClear}
          >
            Forget
          </button>
          <button
            className="btn btn-secondary btn-small"
            type="button"
            disabled={busy}
            onClick={onEnroll}
          >
            Open enrollment
          </button>
        </div>
        {locked && (
          <p className="pin-hint">
            Unlock the device on the device before opening enrollment.
          </p>
        )}
        {secureLock && !configured && (
          <p className="pin-hint">
            Secure lock is on. Without a stored PIN/password, someone must
            unlock on the device.
          </p>
        )}
        {allowFallback && (
          <p className="pin-hint">
            Blind keypad taps can count as failed unlocks. Leave this off unless
            the keypad layout is fixed.
          </p>
        )}
      </div>
    </section>
  )
}

function DeviceStats({ state }: { state?: DeviceSummary['state'] }) {
  if (!state) {
    return (
      <div className="stats-grid">
        <div className="stat-card neutral">
          <span className="stat-icon">
            <Icon name="activity" />
          </span>
          <span className="stat-copy">
            <span className="stat-label">Device state</span>
            <strong>Waiting for the agent…</strong>
          </span>
        </div>
      </div>
    )
  }

  return (
    <div className="stats-grid">
      <StatCard
        icon="check"
        label="Accessibility"
        value={state.a11y ? 'Enabled' : 'Off'}
        tone={state.a11y ? 'success' : 'danger'}
      />
      <StatCard
        icon="bell"
        label="Notifications"
        value={state.notifAccess ? 'Enabled' : 'Off'}
        tone={state.notifAccess ? 'success' : 'danger'}
      />
      <StatCard
        icon="screen"
        label="Screen"
        value={state.screenOn ? (state.locked ? 'Locked' : 'On') : 'Off'}
        tone={state.screenOn && !state.locked ? 'success' : 'warning'}
      />
      <StatCard
        icon="battery"
        label="Battery"
        value={`${state.battery}%${state.charging ? ' · chg' : ''}`}
        tone={state.charging || state.battery > 20 ? 'success' : 'danger'}
      />
      <StatCard
        icon="app"
        label="Foreground app"
        value={state.package ?? 'Unknown'}
        tone="neutral"
      />
    </div>
  )
}

function StatCard({
  icon,
  label,
  value,
  tone
}: {
  icon: IconName
  label: string
  value: string
  tone: 'success' | 'danger' | 'warning' | 'neutral'
}) {
  return (
    <div className={`stat-card ${tone}`}>
      <span className="stat-icon">
        <Icon name={icon} />
      </span>
      <span className="stat-copy">
        <span className="stat-label">{label}</span>
        <strong title={value}>{value}</strong>
      </span>
    </div>
  )
}

function AppRow({
  app,
  disabled,
  recordDisabled,
  onOpen,
  onRecord
}: {
  app: AppInfo
  disabled: boolean
  recordDisabled?: boolean
  onOpen: () => void
  onRecord: () => void
}) {
  return (
    <div className="app-row">
      <span className="app-index">{app.label.slice(0, 1).toUpperCase()}</span>
      <div className="app-copy">
        <strong>{app.label}</strong>
        <span>{app.pkg}</span>
      </div>
      <div className="app-actions">
        <button
          className="btn btn-ghost btn-small"
          title={`Open ${app.label}`}
          aria-label={`Open ${app.label}`}
          onClick={onOpen}
          disabled={disabled}
        >
          Open
        </button>
        <button
          className="btn btn-small app-record"
          title={`Record a macro for ${app.label}`}
          aria-label={`Record a macro for ${app.label}`}
          onClick={onRecord}
          disabled={disabled || recordDisabled === true}
        >
          Record
        </button>
      </div>
    </div>
  )
}

function elementLabel(element: Element) {
  return (
    element.text?.trim() ||
    element.desc?.trim() ||
    element.cls.split('.').pop() ||
    'element'
  )
}

function secureMarker(element: Element) {
  const label = (element.text?.trim() || element.desc?.trim() || '').trim()
  return label.length > 0 && label.length <= 4 ? label : String(element.i)
}

function SnapshotCard({
  snapshot,
  busy,
  editing,
  setEditing,
  onTapElement,
  onScrollElement,
  onSendText,
  gridMode,
  onToggleGrid,
  onTapXY
}: {
  snapshot: SnapshotMessage | null
  busy: boolean
  editing: { element: Element; text: string } | null
  setEditing: (value: { element: Element; text: string } | null) => void
  onTapElement: (element: Element) => void
  onScrollElement: (element: Element, dir: 'up' | 'down') => void
  onSendText: () => void
  gridMode: boolean
  onToggleGrid: () => void
  onTapXY: (x: number, y: number) => void
}) {
  return (
    <section className="panel snapshot-panel">
      <div className="panel-head view-head">
        <div>
          <h2>Device view</h2>
          <span className="panel-sub">
            {snapshot
              ? `${snapshot.pkg ?? 'unknown'} · ${snapshot.elements.length} nodes`
              : 'No capture yet'}
          </span>
        </div>
        <div className="view-actions">
          <span className="live-tag">
            <span className="live-dot" /> frame
          </span>
          <button className="btn btn-ghost btn-small" onClick={onToggleGrid}>
            {gridMode ? 'Hotspots' : 'Grid'}
          </button>
        </div>
      </div>

      {snapshot?.error && <p className="error">{snapshot.error}</p>}
      {snapshot?.secure && (
        <p className="hint secure-hint">
          Android blocked this screenshot (FLAG_SECURE). The hotspots still
          work; Element index is open with the element labels.
        </p>
      )}

      <div className="screen-stage">
        {!snapshot ? (
          <div className="viewport-empty">
            <span>No screen captured</span>
            <small>Use Capture screen to pull a frame from the device.</small>
          </div>
        ) : (
          !snapshot.error && (
            <div className="monitor">
              <div className="screen-chrome">
                <span className="chrome-pkg">
                  <span className="live-dot" />
                  {snapshot.pkg ?? 'unknown'}
                </span>
                <span>
                  {snapshot.w}×{snapshot.h} / {snapshot.elements.length}
                </span>
              </div>
              <div
                className="snapshot"
                style={{ aspectRatio: `${snapshot.w} / ${snapshot.h}` }}
              >
                <img
                  src={`data:image/webp;base64,${snapshot.image}`}
                  alt="Device screen"
                />
                {gridMode ? (
                  <GridOverlay onTap={onTapXY} />
                ) : (
                  snapshot.elements.map((element) => (
                    <button
                      key={element.id}
                      className="hotspot"
                      title={elementLabel(element)}
                      style={{
                        left: `${element.b[0] * 100}%`,
                        top: `${element.b[1] * 100}%`,
                        width: `${(element.b[2] - element.b[0]) * 100}%`,
                        height: `${(element.b[3] - element.b[1]) * 100}%`
                      }}
                      onClick={() => onTapElement(element)}
                      disabled={busy}
                    >
                      <span>
                        {snapshot.secure
                          ? secureMarker(element)
                          : element.i}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )
        )}
      </div>

      {snapshot && !snapshot.error && (
        <p className="hint view-hint">
          {gridMode
            ? 'Grid mode: tap a cell to send a coordinate tap.'
            : snapshot.secure
              ? 'Secure frame: use the labelled hotspots, Element index, or the input bar above.'
              : 'Tap a numbered hotspot to act on an element. The keyboard is in the image; use the input bar above to type.'}
        </p>
      )}

      {editing && (
        <div className="edit-row">
          <span className="micro accent">Text for #{editing.element.i}</span>
          <input
            value={editing.text}
            onChange={(event) =>
              setEditing({ ...editing, text: event.target.value })
            }
            placeholder="Type text…"
            autoFocus
          />
          <button className="btn btn-ink btn-small" onClick={onSendText} disabled={busy}>
            Set text
          </button>
          <button
            className="btn btn-ghost btn-small"
            onClick={() => setEditing(null)}
          >
            Cancel
          </button>
        </div>
      )}

      {snapshot && !snapshot.error && (
        <details
          className="element-index"
          open={snapshot.secure ? true : undefined}
        >
          <summary>
            Element index
            <span className="count">{snapshot.elements.length} nodes</span>
          </summary>
          <div className="elements">
            {snapshot.elements.map((element) => (
              <div className="element" key={element.id}>
                <span className="index">#{element.i}</span>
                <div className="element-main">
                  <div>{elementLabel(element)}</div>
                  <div className="meta">
                    {element.cls}
                    {element.vid ? ` · ${element.vid}` : ''}
                    {element.acts.length ? ` · ${element.acts.join(', ')}` : ''}
                  </div>
                </div>
                <div className="element-actions">
                  <button
                    className="btn btn-outline btn-small"
                    onClick={() => onTapElement(element)}
                    disabled={busy}
                  >
                    Tap
                  </button>
                  {element.editable && (
                    <button
                      className="btn btn-ghost btn-small"
                      onClick={() => setEditing({ element, text: '' })}
                      disabled={busy}
                    >
                      Type
                    </button>
                  )}
                  {element.scrollable && (
                    <>
                      <button
                        className="btn btn-ghost btn-small"
                        onClick={() => onScrollElement(element, 'up')}
                        disabled={busy}
                      >
                        ↑
                      </button>
                      <button
                        className="btn btn-ghost btn-small"
                        onClick={() => onScrollElement(element, 'down')}
                        disabled={busy}
                      >
                        ↓
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
    </section>
  )
}

type ForwardMode = 'all' | 'noAnswer' | 'busy' | 'unreachable'

const FORWARD_MODES: Record<
  ForwardMode,
  { label: string; enable: string; disable: string; status: string }
> = {
  all: { label: 'All calls', enable: '*21*', disable: '#21#', status: '*#21#' },
  noAnswer: { label: 'No answer', enable: '*61*', disable: '#61#', status: '*#61#' },
  busy: { label: 'Busy', enable: '*67*', disable: '#67#', status: '*#67#' },
  unreachable: {
    label: 'Unreachable',
    enable: '*62*',
    disable: '#62#',
    status: '*#62#'
  }
}

function NotifyPanel({
  draft,
  onChange,
  pending,
  notice,
  online,
  onSend,
  onDismissNotice,
  onReset
}: {
  draft: NotifyPayload
  onChange: (patch: Partial<NotifyPayload>) => void
  pending: boolean
  notice: { ok: boolean; text: string } | null
  online: boolean
  onSend: () => void
  onDismissNotice: () => void
  onReset: () => void
}) {
  const ready = draft.title.trim().length > 0 && draft.message.trim().length > 0
  const previewName = draft.appName.trim() || 'RC Agent'
  const previewTitle = draft.title.trim() || 'Notification title'
  const previewMessage = draft.message.trim() || 'Your message appears here on the device.'
  const silent = !draft.sound && !draft.vibration

  return (
    <section className="panel notify-panel">
      <div className="panel-head">
        <div>
          <h2>Notify device</h2>
          <span className="panel-sub">
            Post a notification card to the device's notification shade.
          </span>
        </div>
        <div className="panel-actions">
          <button className="btn btn-ghost btn-small" onClick={onReset} type="button">
            Reset
          </button>
        </div>
      </div>

      <div className="notify-layout">
        <form
          className="notify-form"
          onSubmit={(event) => {
            event.preventDefault()
            if (ready && online && !pending) onSend()
          }}
        >
          <label className="field">
            <span>App name</span>
            <input
              value={draft.appName}
              maxLength={40}
              onChange={(event) => onChange({ appName: event.target.value })}
              placeholder="RC Agent"
            />
            <em className="notify-field-hint">
              Shown on the notification card. Defaults to RC Agent.
            </em>
          </label>

          <label className="field">
            <span>Title</span>
            <input
              value={draft.title}
              maxLength={80}
              onChange={(event) => onChange({ title: event.target.value })}
              placeholder="Security alert"
              required
            />
          </label>

          <label className="field">
            <span>Message</span>
            <textarea
              value={draft.message}
              maxLength={500}
              rows={4}
              onChange={(event) => onChange({ message: event.target.value })}
              placeholder="Write the notification message…"
              required
            />
          </label>

          <label className="field">
            <span>Subtitle</span>
            <input
              value={draft.subtitle}
              maxLength={100}
              onChange={(event) => onChange({ subtitle: event.target.value })}
              placeholder="Optional supporting line"
            />
          </label>

          <div className="notify-toggles" role="group" aria-label="Alert behavior">
            <button
              type="button"
              className={`notify-toggle ${draft.sound ? 'on' : ''}`}
              aria-pressed={draft.sound}
              onClick={() => onChange({ sound: !draft.sound })}
            >
              <span className="notify-toggle-track">
                <span className="notify-toggle-thumb" />
              </span>
              <span className="notify-toggle-copy">
                <strong>Sound</strong>
                <span>Play the default notification sound</span>
              </span>
            </button>

            <button
              type="button"
              className={`notify-toggle ${draft.vibration ? 'on' : ''}`}
              aria-pressed={draft.vibration}
              onClick={() => onChange({ vibration: !draft.vibration })}
            >
              <span className="notify-toggle-track">
                <span className="notify-toggle-thumb" />
              </span>
              <span className="notify-toggle-copy">
                <strong>Vibration</strong>
                <span>Vibrate the device when it arrives</span>
              </span>
            </button>
          </div>

          <div className="notify-submit">
            <button
              className="btn btn-primary notify-button"
              type="submit"
              disabled={!ready || !online || pending}
            >
              <Icon name="notify" />
              {pending ? 'Sending…' : 'Notify device'}
            </button>
            <span className="panel-sub">
              {!online
                ? 'Device is offline. Reconnect it to send.'
                : ready
                  ? `${draft.message.length}/500 characters`
                  : 'Add a title and message to send.'}
            </span>
          </div>

          {notice && (
            <div className="notify-notice">
              <NoticeBar notice={notice} onDismiss={onDismissNotice} />
            </div>
          )}
        </form>

        <aside className="notify-preview">
          <div className="notify-preview-head">
            <span>Live preview</span>
            <span className="notify-preview-tag">Shade card</span>
          </div>
          <div className="notify-card">
            <div className="notify-card-top">
              <span className="notify-card-icon">
                <Icon name="notify" size={15} />
              </span>
              <span className="notify-card-app">{previewName}</span>
              <span className="notify-card-time">now</span>
            </div>
            <strong className="notify-card-title">{previewTitle}</strong>
            {draft.subtitle.trim() && (
              <span className="notify-card-subtitle">{draft.subtitle.trim()}</span>
            )}
            <p
              className={`notify-card-message ${
                draft.message.trim() ? '' : 'placeholder'
              }`}
            >
              {previewMessage}
            </p>
            <div className="notify-card-foot">
              {draft.sound && <span className="notify-chip">Sound</span>}
              {draft.vibration && <span className="notify-chip">Vibration</span>}
              {silent && <span className="notify-chip muted">Silent</span>}
            </div>
          </div>
          <p className="notify-preview-note">
            Delivered as a heads-up alert and kept in the notification shade. The
            device draws the final card using its own notification style.
          </p>
        </aside>
      </div>
    </section>
  )
}

function PhonePanel({
  telephony,
  messages,
  loading,
  smsPending,
  forwardPending,
  notice,
  onDismissNotice,
  onRefresh,
  onSendSms,
  onCallForward
}: {
  telephony: TelephonyInfo | null
  messages: SmsRecord[]
  loading: boolean
  smsPending: boolean
  forwardPending: boolean
  notice: { ok: boolean; text: string; scope: 'sms' | 'forward' | 'list' } | null
  onDismissNotice: () => void
  onRefresh: () => void
  onSendSms: (to: string, body: string, subId: number) => void
  onCallForward: (code: string, subId: number) => void
}) {
  const sims = telephony?.sims ?? []
  const permissions = telephony?.permissions
  const money = useMemo(() => extractMoney(messages), [messages])
  const [smsTo, setSmsTo] = useState('')
  const [smsBody, setSmsBody] = useState('')
  const [smsSubId, setSmsSubId] = useState('')
  const [forwardMode, setForwardMode] = useState<ForwardMode>('all')
  const [forwardNumber, setForwardNumber] = useState('')
  const [forwardSubId, setForwardSubId] = useState('')
  const [rawCode, setRawCode] = useState('')

  const simIds = new Set(sims.map((sim) => String(sim.subId)))
  const lineValue = (value: string) =>
    value && simIds.has(value) ? value : sims[0] ? String(sims[0].subId) : ''
  const activeSmsSub = Number(lineValue(smsSubId)) || -1
  const activeForwardSub = Number(lineValue(forwardSubId)) || -1
  const cleanNumber = forwardNumber.replace(/[^\d+]/g, '')
  const preset = FORWARD_MODES[forwardMode]
  const enableCode = cleanNumber ? `${preset.enable}${cleanNumber}#` : ''
  const canSend = Boolean(smsTo.trim() && smsBody.trim() && sims.length && !smsPending)
  const sendPreset = (action: 'enable' | 'disable' | 'status') => {
    const code =
      action === 'enable'
        ? enableCode
        : action === 'disable'
          ? preset.disable
          : preset.status
    if (code) onCallForward(code, activeForwardSub)
  }

  return (
    <div className="phone-layout">
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Lines</h2>
            <span className="panel-sub">
              {sims.length} SIM{sims.length === 1 ? '' : 's'} ·{' '}
              {telephony ? 'live read' : 'waiting for device'}
            </span>
          </div>
          <div className="panel-actions">
            <button className="btn btn-ghost btn-small" onClick={onRefresh}>
              Refresh
            </button>
          </div>
        </div>

        {sims.length > 0 ? (
          <div className="sim-list">
            {sims.map((sim) => (
              <div className="sim-row" key={sim.subId}>
                <span className="sim-slot">
                  SIM {sim.slotIndex + 1}
                </span>
                <span className="sim-number">
                  {sim.number?.trim() || 'Number not provisioned'}
                </span>
                <span className="sim-carrier">
                  {sim.carrierName || 'Unknown carrier'}
                  <span>
                    {sim.countryIso ?? '—'} · {sim.mcc ?? '—'}/{sim.mnc ?? '—'}
                  </span>
                </span>
                <span className="sim-signal">{signalLabel(sim)}</span>
                <span className={`sim-state ${sim.simState === 'Ready' ? 'ok' : 'bad'}`}>
                  {sim.simState ?? 'Unknown'}
                </span>
                <div className="sim-meta">
                  <span>Data {sim.dataEnabled ? 'on' : 'off'}</span>
                  <span>Roaming {sim.roaming ? 'yes' : 'no'}</span>
                  <span>Subscription {sim.subId}</span>
                  <span>
                    {sim.serial
                      ? `ICCID ••••${sim.serial.slice(-4)}`
                      : 'ICCID —'}
                  </span>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="phone-empty">
            <span className="empty-index">No lines</span>
            <h3>No SIM detected.</h3>
            <p>
              {telephony?.error ??
                'Connect a physical device with an active SIM. Emulators report no subscriptions.'}
            </p>
          </div>
        )}

        <div className="perm-strip">
          <span className="micro">Agent permissions</span>
          <Perm ok={permissions?.readPhoneState} label="Phone state" />
          <Perm ok={permissions?.readPhoneNumbers} label="Numbers" />
          <Perm ok={permissions?.readSms} label="Read SMS" />
          <Perm ok={permissions?.sendSms} label="Send SMS" />
          <Perm ok={permissions?.callPhone} label="Calls" />
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Call forwarding</h2>
            <span className="panel-sub">carrier USSD · may prompt on device</span>
          </div>
        </div>

        {notice?.scope === 'forward' && (
          <NoticeBar notice={notice} onDismiss={onDismissNotice} />
        )}

        <div className="forward-form">
          <label className="field">
            <span>Line</span>
            <select
              value={lineValue(forwardSubId)}
              onChange={(event) => setForwardSubId(event.target.value)}
              disabled={sims.length === 0}
            >
              {sims.map((sim) => (
                <option key={sim.subId} value={sim.subId}>
                  SIM {sim.slotIndex + 1} · {sim.carrierName ?? 'carrier'}
                </option>
              ))}
              {sims.length === 0 && <option value="">No line</option>}
            </select>
          </label>
          <label className="field">
            <span>Rule</span>
            <select
              value={forwardMode}
              onChange={(event) =>
                setForwardMode(event.target.value as ForwardMode)
              }
            >
              {Object.entries(FORWARD_MODES).map(([key, value]) => (
                <option key={key} value={key}>
                  {value.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Forward to</span>
            <input
              value={forwardNumber}
              onChange={(event) => setForwardNumber(event.target.value)}
              placeholder="+91…"
              inputMode="tel"
            />
          </label>
          <div className="forward-actions">
            <button
              className="btn btn-ink"
              disabled={!enableCode || forwardPending}
              onClick={() => sendPreset('enable')}
            >
              Enable
            </button>
            <button
              className="btn btn-outline"
              disabled={forwardPending}
              onClick={() => sendPreset('disable')}
            >
              Disable
            </button>
            <button
              className="btn btn-ghost"
              disabled={forwardPending}
              onClick={() => sendPreset('status')}
            >
              Status
            </button>
          </div>
        </div>

        <div className="forward-preview">
          <span className="micro">Preset code</span>
          <code>{enableCode || `${preset.enable}<number>#`}</code>
          <span className="micro">Raw USSD</span>
          <div className="raw-ussd">
            <input
              value={rawCode}
              onChange={(event) => setRawCode(event.target.value)}
              placeholder="*21*…"
              inputMode="tel"
            />
            <button
              className="btn btn-outline btn-small"
              disabled={!rawCode.trim() || forwardPending}
              onClick={() => onCallForward(rawCode.trim(), activeForwardSub)}
            >
              {forwardPending ? 'Waiting…' : 'Send code'}
            </button>
          </div>
        </div>

        <p className="hint">
          Forwarding uses the carrier’s USSD service; the exact codes and
          whether the network allows them vary by operator. The agent sends the
          code and reports the network response. Some carriers require the
          device screen to confirm.
        </p>
      </section>
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Messages</h2>
            <span className="panel-sub">
              {loading ? 'reading inbox…' : `${messages.length} recent · auto-updates`}
            </span>
          </div>
          <div className="panel-actions">
            <button className="btn btn-ghost btn-small" onClick={onRefresh}>
              Refresh
            </button>
          </div>
        </div>

        {notice?.scope === 'list' && (
          <NoticeBar notice={notice} onDismiss={onDismissNotice} />
        )}

        <MoneySummary entries={money} />

        <div className="sms-layout">
          <div className="sms-list">
            {loading && <p className="empty">Reading the inbox…</p>}
            {!loading && messages.length === 0 && (
              <p className="empty">
                {permissions && !permissions.readSms
                  ? 'Read SMS is off. Grant it on the device to list messages.'
                  : 'No inbox messages.'}
              </p>
            )}
            {messages.map((message) => (
              <details className="sms-row" key={message.id}>
                <summary>
                  <span className="sms-address">
                    {formatAddress(message.address)}
                  </span>
                  <span className="sms-time">{formatSmsTime(message.date)}</span>
                  <span className="sms-line">
                    {message.slotIndex != null
                      ? `SIM ${message.slotIndex + 1}`
                      : 'SIM —'}
                  </span>
                  <span className="sms-preview">
                    {message.body || '(empty message)'}
                  </span>
                </summary>
                <p className="sms-body">{message.body || '(empty message)'}</p>
              </details>
            ))}
          </div>

          <div className="sms-compose">
            <div className="compose-head">
              <h3>Send SMS</h3>
              <span className="panel-sub">direct · no app</span>
            </div>
            {notice?.scope === 'sms' && (
              <NoticeBar notice={notice} onDismiss={onDismissNotice} />
            )}
            <label className="field">
              <span>Line</span>
              <select
                value={lineValue(smsSubId)}
                onChange={(event) => setSmsSubId(event.target.value)}
                disabled={sims.length === 0}
              >
                {sims.map((sim) => (
                  <option key={sim.subId} value={sim.subId}>
                    SIM {sim.slotIndex + 1} · {sim.carrierName ?? 'carrier'}
                  </option>
                ))}
                {sims.length === 0 && <option value="">No line</option>}
              </select>
            </label>
            <label className="field">
              <span>To</span>
              <input
                value={smsTo}
                onChange={(event) => setSmsTo(event.target.value)}
                placeholder="+91…"
                inputMode="tel"
              />
            </label>
            <label className="field">
              <span>Message</span>
              <textarea
                value={smsBody}
                onChange={(event) => setSmsBody(event.target.value)}
                placeholder="Text to send from the device"
                rows={4}
              />
            </label>
            <div className="compose-foot">
              <span className="panel-sub">{smsBody.length} chars</span>
              <button
                className="btn btn-ink"
                disabled={!canSend}
                onClick={() => onSendSms(smsTo, smsBody, activeSmsSub)}
              >
                {smsPending ? 'Sending…' : 'Send SMS'}
              </button>
            </div>
            {sims.length === 0 && (
              <p className="hint">A line is required before sending SMS.</p>
            )}
            {permissions && !permissions.sendSms && (
              <p className="hint">SEND_SMS is off on the agent.</p>
            )}
          </div>
        </div>
      </section>

    </div>
  )
}

type MoneyKind = 'debit' | 'credit' | 'balance'

interface MoneyEntry {
  key: string
  kind: MoneyKind
  amount: number
  balance: number | null
  source: string
  account: string | null
  date: number
  address: string
}

const MONEY_WORDS =
  /(bank|a\/c|account|card|upi|vpa|wallet|txn|transaction|balance|debit|credit|paid|payment|received|spent|withdrawn|deposited|refund|cashback)/i

function extractMoney(messages: SmsRecord[]): MoneyEntry[] {
  const entries: MoneyEntry[] = []

  for (const message of messages) {
    const body = message.body || ''
    if (!body || !MONEY_WORDS.test(body)) continue
    const amounts = [...body.matchAll(/(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/gi)]
      .map((match) => Number((match[1] ?? '').replace(/,/g, '')))
      .filter((amount) => Number.isFinite(amount) && amount > 0)
    if (amounts.length === 0) continue

    const balanceMatch = body.match(
      /(?:available\s+balance|avl\.?\s*bal(?:ance)?|balance|bal)[^0-9₹]{0,18}(?:₹|rs\.?|inr)?\s*([\d,]+(?:\.\d{1,2})?)/i
    )
    const rawBalance = balanceMatch?.[1]?.replace(/,/g, '')
    const parsedBalance = rawBalance ? Number(rawBalance) : null
    const balance =
      parsedBalance !== null && Number.isFinite(parsedBalance) ? parsedBalance : null

    let kind: MoneyKind = 'balance'
    if (/\bcredited\b|\breceived\b|\bdeposit(?:ed)?\b|\brefund\b|\breversed\b|\bcashback\b|\bcredit\s+(?:of|with|to)\b/i.test(body)) {
      kind = 'credit'
    } else if (/\bdebit(?:ed)?\b|\bwithdrawn?\b|\bspent\b|\bpaid\b|\bpurchase\b|\bsent\b|\btransferred to\b/i.test(body)) {
      kind = 'debit'
    } else if (balance === null) {
      continue
    }

    let amount = amounts[0]
    if (kind === 'balance' && balance !== null) {
      amount = balance
    } else if (balance !== null && amount === balance && amounts.length > 1) {
      amount = amounts.find((candidate) => candidate !== balance) ?? amount
    }

    entries.push({
      key: message.id,
      kind,
      amount,
      balance,
      source: moneySource(message.address),
      account: moneyAccount(body),
      date: message.date,
      address: message.address
    })
  }

  return entries
}

function moneySource(address: string) {
  const value = (address || '').toUpperCase()
  const sources: Array<[RegExp, string]> = [
    [/SBI|SBIN/, 'SBI'],
    [/HDFC/, 'HDFC'],
    [/ICICI/, 'ICICI'],
    [/AXIS/, 'Axis'],
    [/KOTAK/, 'Kotak'],
    [/PNB/, 'PNB'],
    [/BOB|BARODA/, 'Bank of Baroda'],
    [/IDFC/, 'IDFC'],
    [/AIRTEL/, 'Airtel'],
    [/PAYTM/, 'Paytm'],
    [/PHONEPE/, 'PhonePe'],
    [/GPAY|GOOGLE/, 'GPay'],
    [/AMEX/, 'Amex'],
    [/CRED/, 'CRED']
  ]
  for (const [pattern, label] of sources) {
    if (pattern.test(value)) return label
  }
  return address || 'Bank'
}

function moneyAccount(body: string) {
  const match = body.match(
    /(?:a\/c|acct|account)\s*(?:no\.?)?\s*(?:xx|x+|\*+)?\s*(\d{3,4})\b/i
  )
  return match ? `A/c ••${match[1]}` : null
}

function formatINR(value: number) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(value)
}

function MoneySummary({ entries }: { entries: MoneyEntry[] }) {
  const latestBalance = entries.find((entry) => entry.balance !== null)
  const recent = entries.slice(0, 4)

  return (
    <div className="money-summary">
      <div className="money-summary-head">
        <div className="money-title">
          <h3>Money</h3>
          <span>
            {entries.length
              ? `${entries.length} bank message${entries.length === 1 ? '' : 's'}`
              : 'No bank messages in the latest inbox'}
          </span>
        </div>
        {latestBalance?.balance != null && (
          <div className="money-balance">
            <span>Latest balance</span>
            <strong>{formatINR(latestBalance.balance)}</strong>
            <small>
              {latestBalance.source}
              {latestBalance.account ? ` · ${latestBalance.account}` : ''}
            </small>
          </div>
        )}
      </div>

      {recent.length > 0 ? (
        <div className="money-rows">
          {recent.map((entry) => (
            <div className={`money-row ${entry.kind}`} key={entry.key}>
              <span className={`money-kind ${entry.kind}`}>{entry.kind}</span>
              <strong>{formatINR(entry.amount)}</strong>
              <span className="money-source">
                {entry.source}
                {entry.account ? ` · ${entry.account}` : ''}
              </span>
              <span className="money-time">{formatSmsTime(entry.date)}</span>
            </div>
          ))}
        </div>
      ) : (
        <p className="money-empty">
          Debits, credits, and balances from the latest SMS will appear here.
        </p>
      )}
    </div>
  )
}

function NoticeBar({
  notice,
  onDismiss
}: {
  notice: { ok: boolean; text: string }
  onDismiss: () => void
}) {
  return (
    <div className={`phone-notice ${notice.ok ? 'ok' : 'bad'}`} role="status">
      <span className="status-dot" />
      <span>{notice.text}</span>
      <button
        className="notice-close"
        onClick={onDismiss}
        aria-label="Dismiss"
      >
        ×
      </button>
    </div>
  )
}

function Perm({ ok, label }: { ok?: boolean; label: string }) {
  return (
    <span className={`perm ${ok ? 'ok' : 'bad'}`}>
      <span className="status-dot" />
      {label}
    </span>
  )
}

function signalLabel(sim: SimInfo) {
  if (sim.signalDbm != null) return `${sim.signalDbm} dBm`
  if (sim.signalLevel != null) return `Level ${sim.signalLevel}/4`
  return 'Signal —'
}

function formatAddress(address: string) {
  if (!address) return 'Unknown sender'
  return address
}

function formatSmsTime(ts: number) {
  if (!ts) return '—'
  return new Date(ts).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

const PARAM_LABELS: Record<string, string> = {
  upiId: 'UPI ID',
  bank: 'Bank account',
  amount: 'Amount (₹)',
  nickname: 'Nickname'
}

function paramLabel(key: string, param?: MacroParam) {
  if (param?.label?.trim()) return param.label
  if (PARAM_LABELS[key]) return PARAM_LABELS[key]
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : key
}

function initialParamValue(param?: MacroParam) {
  if (!param) return ''
  if (param.default != null) return String(param.default)
  if (param.type === 'select') {
    return param.options?.[0] ? String(param.options[0].value) : ''
  }
  return ''
}

function resolveParamTemplate(
  template: string,
  macro: Macro,
  params: Record<string, string>
) {
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, raw: string) => {
    const expression = raw.trim()
    if (expression.endsWith('.secretRef')) {
      const key = expression.slice(0, -'.secretRef'.length)
      const selected = params[key] ?? ''
      const option = macro.params?.[key]?.options?.find(
        (candidate) => String(candidate.value) === String(selected)
      )
      return option?.secretRef ?? ''
    }
    return params[expression] ?? ''
  })
}

function stepConditionMet(
  when: Macro['steps'][number]['when'],
  params: Record<string, string>
) {
  if (!when) return true
  const value = params[when.param] ?? ''
  if (when.equals != null && String(value) !== String(when.equals)) return false
  if (when.notEquals != null && String(value) === String(when.notEquals)) {
    return false
  }
  return true
}

const COMMON_PIN_REFS = ['upi-pin', 'upi-pin-2', 'upi-pin-3']

function pinSecretChoices(secrets: SecretInfo[], current?: string) {
  const names = new Set<string>(COMMON_PIN_REFS)
  for (const secret of secrets) names.add(secret.name)
  if (current) names.add(current)
  const order = new Map(COMMON_PIN_REFS.map((ref, index) => [ref, index]))
  return [...names].sort((left, right) => {
    const leftOrder = order.get(left)
    const rightOrder = order.get(right)
    if (leftOrder != null && rightOrder != null) return leftOrder - rightOrder
    if (leftOrder != null) return -1
    if (rightOrder != null) return 1
    return left.localeCompare(right)
  })
}

function BankPinBox({
  secretRef,
  knownSecrets,
  secretChoices,
  onSelectSecret,
  fieldLabel,
  optionLabel,
  draft,
  onDraft,
  onSave
}: {
  secretRef: string
  knownSecrets: Set<string>
  secretChoices: string[]
  onSelectSecret?: (secretRef: string) => void
  fieldLabel: string
  optionLabel: string
  draft: string
  onDraft: (value: string) => void
  onSave: () => void
}) {
  const ready = !!secretRef && knownSecrets.has(secretRef)
  return (
    <div className={`bank-pin ${ready ? 'pin-ready' : 'pin-missing'}`}>
      {onSelectSecret && (
        <label className="pin-picker">
          <span>PIN secret</span>
          <select
            value={secretRef}
            aria-label={`${fieldLabel} PIN secret for ${optionLabel}`}
            onChange={(event) => onSelectSecret(event.target.value)}
          >
            {!secretRef && <option value="">Select a PIN…</option>}
            {secretChoices.map((ref) => (
              <option key={ref} value={ref}>
                {ref}
                {knownSecrets.has(ref) ? '' : ' · not saved'}
              </option>
            ))}
          </select>
        </label>
      )}
      {ready ? (
        <span className="pin-status">
          <span className="pin-dot" aria-hidden="true" />
          PIN ready
          <code className="pin-ref">{secretRef}</code>
        </span>
      ) : secretRef ? (
        <>
          <span className="pin-status">
            <span className="pin-dot" aria-hidden="true" />
            No PIN saved for this bank
          </span>
          <div className="pin-save-row">
            <input
              type="password"
              inputMode="numeric"
              autoComplete="off"
              placeholder="Enter UPI PIN"
              aria-label={`${fieldLabel} PIN for ${optionLabel}`}
              value={draft}
              onChange={(event) => onDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && draft.trim()) {
                  event.preventDefault()
                  onSave()
                }
              }}
            />
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={!draft.trim()}
              onClick={onSave}
            >
              Save PIN
            </button>
          </div>
          <span className="pin-ref">
            Stored as <code>{secretRef}</code>
          </span>
        </>
      ) : (
        <span className="pin-status">
          <span className="pin-dot" aria-hidden="true" />
          No PIN reference is configured for this option
        </span>
      )}
    </div>
  )
}

const QUICK_PAY_APPS = [
  { key: 'phonepe', label: 'PhonePe', macroId: 'builtin-phonepe-quickpay' },
  { key: 'gpay', label: 'Google Pay', macroId: 'builtin-gpay-quickpay' },
  { key: 'paytm', label: 'Paytm', macroId: 'builtin-paytm-quickpay' }
] as const

type QuickPayAppKey = (typeof QUICK_PAY_APPS)[number]['key']

const UPI_ID_PATTERN = /^[A-Za-z0-9._-]{2,256}@[A-Za-z0-9.-]{2,64}$/
const UPI_AMOUNT_PATTERN = /^\d+(?:\.\d{1,2})?$/

interface ParsedUpiLink {
  base: string
  upiId: string
  payeeName: string
  amount: string
  note: string
  reference: string
  transactionId: string
  appHint: QuickPayAppKey | null
  error: string | null
}

function parseUpiPaymentLink(raw: string): ParsedUpiLink {
  const empty: ParsedUpiLink = {
    base: '',
    upiId: '',
    payeeName: '',
    amount: '',
    note: '',
    reference: '',
    transactionId: '',
    appHint: null,
    error: null
  }
  const text = raw.trim()
  if (!text) return { ...empty, error: 'Paste a UPI payment link.' }
  if (/\s/.test(text)) {
    return { ...empty, error: 'UPI links cannot contain spaces.' }
  }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return {
      ...empty,
      error: 'Enter a valid UPI link, e.g. upi://pay?pa=name@bank&am=25.00&cu=INR.'
    }
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase()
  const authority = url.host.toLowerCase()
  const path = url.pathname.replace(/^\/+|\/+$/g, '').toLowerCase()
  const base = `${scheme}://${authority}${path ? `/${path}` : ''}`
  let allowed = false
  let appHint: QuickPayAppKey | null = null
  if (scheme === 'upi') {
    allowed = authority === 'pay' && !path
  } else if (scheme === 'phonepe') {
    allowed = authority === 'pay' || (authority === 'upi' && path === 'pay')
    appHint = 'phonepe'
  } else if (scheme === 'tez' || scheme === 'gpay') {
    allowed = authority === 'upi' && path === 'pay'
    appHint = 'gpay'
  } else if (scheme === 'paytmmp') {
    allowed = authority === 'pay' || (authority === 'upi' && path === 'pay')
    appHint = 'paytm'
  }
  if (!allowed) {
    return {
      ...empty,
      error:
        'Unsupported link scheme. Use upi://pay or an app-specific PhonePe, GPay, or Paytm link.'
    }
  }
  const params = url.searchParams
  const pa = (params.get('pa') ?? '').trim()
  if (!pa) return { ...empty, error: 'The link is missing the payee UPI ID (pa).' }
  if (!UPI_ID_PATTERN.test(pa)) {
    return { ...empty, error: 'The link has an invalid UPI ID (pa).' }
  }
  const amount = (params.get('am') ?? '').trim()
  if (!amount) {
    return {
      ...empty,
      error: 'The link is missing the amount (am). Use Enter details to type it.'
    }
  }
  const numericAmount = Number(amount)
  if (
    !UPI_AMOUNT_PATTERN.test(amount) ||
    !Number.isFinite(numericAmount) ||
    numericAmount <= 0
  ) {
    return {
      ...empty,
      error: 'The link has an invalid amount (am). Use up to 2 decimals.'
    }
  }
  const currency = (params.get('cu') ?? '').trim().toUpperCase()
  if (currency && currency !== 'INR') {
    return { ...empty, error: 'Only INR UPI links are supported.' }
  }
  return {
    base,
    upiId: pa,
    payeeName: (params.get('pn') ?? '').trim() || 'Payee',
    amount,
    note: (params.get('tn') ?? '').trim().slice(0, 50),
    reference: (params.get('tr') ?? '').trim().slice(0, 128),
    transactionId: (params.get('tid') ?? '').trim().slice(0, 128),
    appHint,
    error: null
  }
}

function QuickUpiPayPanel({
  macros,
  secrets,
  disabled,
  online,
  onRun,
  onSaveSecret,
  onUpdatePin
}: {
  macros: Macro[]
  secrets: SecretInfo[]
  disabled: boolean
  online: boolean
  onRun: (macro: Macro, params: Record<string, string>) => void
  onSaveSecret: (name: string, value: string) => boolean
  onUpdatePin: (
    macro: Macro,
    paramKey: string,
    optionValue: string,
    secretRef: string
  ) => void
}) {
  const [appKey, setAppKey] = useState<QuickPayAppKey>('phonepe')
  const [inputMode, setInputMode] = useState<'details' | 'link'>('details')
  const [linkInput, setLinkInput] = useState('')
  const [upiId, setUpiId] = useState('')
  const [payeeName, setPayeeName] = useState('Payee')
  const [amount, setAmount] = useState('1')
  const [bankValues, setBankValues] = useState<Record<string, string>>({})
  const [linkValues, setLinkValues] = useState<Record<string, string>>({})
  const [pinDrafts, setPinDrafts] = useState<Record<string, string>>({})

  const app = QUICK_PAY_APPS.find((item) => item.key === appKey) ?? QUICK_PAY_APPS[0]
  const macro = macros.find((item) => item.id === app.macroId)
  const bankParam = macro?.params?.bank
  const options = bankParam?.options ?? []
  const linkParam = macro?.params?.link
  const linkOptions = linkParam?.options ?? []
  const selectedLink =
    linkOptions.find(
      (option) =>
        String(option.value) ===
        String(
          linkValues[appKey] ??
            linkParam?.default ??
            linkOptions[0]?.value ??
            ''
        )
    ) ?? linkOptions[0]
  const linkValue = String(selectedLink?.value ?? '')
  const selectedOption =
    options.find(
      (option) =>
        String(option.value) ===
        String(bankValues[appKey] ?? bankParam?.default ?? options[0]?.value ?? '')
    ) ?? options[0]
  const secretRef = selectedOption?.secretRef?.trim() ?? ''
  const tracksSecrets = options.some((option) => !!option.secretRef)
  const knownSecrets = new Set(
    secrets.flatMap((secret) => [secret.name, secret.id])
  )
  const secretChoices = pinSecretChoices(secrets, secretRef)
  const pinReady = !!secretRef && knownSecrets.has(secretRef)
  const draft = secretRef ? pinDrafts[secretRef] ?? '' : ''
  const usingLink = inputMode === 'link'
  const parsedLink = parseUpiPaymentLink(linkInput)
  const linkMismatch =
    usingLink &&
    !parsedLink.error &&
    !!parsedLink.appHint &&
    parsedLink.appHint !== appKey
  const linkTargetLabel = parsedLink.appHint
    ? QUICK_PAY_APPS.find((item) => item.key === parsedLink.appHint)?.label ??
      parsedLink.appHint
    : null
  const effectiveUpiId = usingLink ? parsedLink.upiId : upiId.trim()
  const effectivePayeeName = usingLink
    ? parsedLink.payeeName
    : payeeName.trim() || 'Payee'
  const effectiveAmount = usingLink ? parsedLink.amount : amount.trim()
  const effectiveLink = usingLink ? parsedLink.base : linkValue
  const effectiveNote = usingLink ? parsedLink.note : ''
  const effectiveReference = usingLink ? parsedLink.reference : ''
  const effectiveTransactionId = usingLink ? parsedLink.transactionId : ''
  const amountValue = Number(effectiveAmount)
  const canPay =
    !!macro &&
    !!selectedOption &&
    (!usingLink || (!parsedLink.error && !linkMismatch)) &&
    !!effectiveUpiId &&
    !!effectiveAmount &&
    Number.isFinite(amountValue) &&
    amountValue > 0 &&
    (!tracksSecrets || pinReady) &&
    !disabled

  const submit = () => {
    if (!macro || !selectedOption || !canPay) return
    const params: Record<string, string> = {}
    for (const key of Object.keys(macro.params ?? {})) {
      if (key === 'upiId') params[key] = effectiveUpiId
      else if (key === 'payeeName') params[key] = effectivePayeeName
      else if (key === 'amount') params[key] = effectiveAmount
      else if (key === 'note') params[key] = effectiveNote
      else if (key === 'reference') params[key] = effectiveReference
      else if (key === 'transactionId') {
        params[key] = effectiveTransactionId
      } else if (key === 'bank') params[key] = String(selectedOption.value)
      else if (key === 'link') params[key] = effectiveLink
      else params[key] = ''
    }
    onRun(macro, params)
  }

  return (
    <section className="quick-pay">
      <details className="quick-pay-details">
        <summary className="quick-pay-summary">
          <span className="quick-pay-summary-copy">
            <strong>Quick UPI pay</strong>
            <span>
              Opens the payment app with payee and amount prefilled using a UPI
              link, then enters the selected bank&apos;s saved PIN.
            </span>
          </span>
        </summary>

        <div className="quick-pay-body">
          <div className="quick-pay-controls">
            <div className="quick-pay-apps" role="tablist" aria-label="Payment app">
              {QUICK_PAY_APPS.map((item) => (
                <button
                  type="button"
                  role="tab"
                  aria-selected={appKey === item.key}
                  key={item.key}
                  className={`quick-app ${appKey === item.key ? 'active' : ''}`}
                  onClick={() => setAppKey(item.key)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            {!usingLink && linkOptions.length > 0 && (
              <label className="quick-link-select">
                <span>Link</span>
                <select
                  value={linkValue}
                  onChange={(event) =>
                    setLinkValues({
                      ...linkValues,
                      [appKey]: event.target.value
                    })
                  }
                >
                  {linkOptions.map((option) => (
                    <option
                      key={String(option.value)}
                      value={String(option.value)}
                    >
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          {!macro ? (
            <p className="hint quick-pay-missing">
              Quick-pay macro for {app.label} is not loaded. Restart the relay to
              seed the built-in deep-link macros.
            </p>
          ) : (
            <form
              className="quick-pay-form"
              onSubmit={(event) => {
                event.preventDefault()
                submit()
              }}
            >
          <div className="quick-pay-mode" role="tablist" aria-label="Input mode">
            <button
              type="button"
              role="tab"
              aria-selected={!usingLink}
              className={`quick-mode ${!usingLink ? 'active' : ''}`}
              onClick={() => setInputMode('details')}
            >
              Enter details
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={usingLink}
              className={`quick-mode ${usingLink ? 'active' : ''}`}
              onClick={() => setInputMode('link')}
            >
              Paste UPI link
            </button>
          </div>

          {!usingLink ? (
            <div className="quick-pay-grid">
              <label className="quick-field quick-field-wide">
                <span>UPI ID</span>
                <input
                  value={upiId}
                  onChange={(event) => setUpiId(event.target.value)}
                  placeholder="name@bank"
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <label className="quick-field">
                <span>Payee name</span>
                <input
                  value={payeeName}
                  onChange={(event) => setPayeeName(event.target.value)}
                  placeholder="Payee"
                />
              </label>
              <label className="quick-field quick-field-amount">
                <span>Amount (₹)</span>
                <input
                  type="number"
                  inputMode="decimal"
                  min="1"
                  step="0.01"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                />
              </label>
            </div>
          ) : (
            <div className="quick-link-mode">
              <label className="quick-field quick-link-input">
                <span>UPI payment link</span>
                <input
                  value={linkInput}
                  onChange={(event) => {
                    const next = event.target.value
                    setLinkInput(next)
                    const parsed = parseUpiPaymentLink(next)
                    if (
                      !parsed.error &&
                      parsed.appHint &&
                      parsed.appHint !== appKey
                    ) {
                      setAppKey(parsed.appHint)
                    }
                  }}
                  placeholder="upi://pay?pa=name@bank&pn=Payee&am=25.00&cu=INR"
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              {linkInput.trim() &&
                (parsedLink.error ? (
                  <p className="quick-link-error">{parsedLink.error}</p>
                ) : (
                  <>
                    <div className="quick-link-preview">
                      <span>
                        <strong>{parsedLink.payeeName}</strong> ·{' '}
                        <code>{parsedLink.upiId}</code>
                      </span>
                      <span>₹{Number(parsedLink.amount).toFixed(2)}</span>
                    </div>
                    <p className="quick-link-scheme">
                      Uses <code>{parsedLink.base}</code>
                    </p>
                    {(parsedLink.reference ||
                      parsedLink.transactionId ||
                      parsedLink.note) && (
                      <div className="quick-link-meta">
                        {parsedLink.reference && (
                          <span>
                            Ref <code>{parsedLink.reference}</code>
                          </span>
                        )}
                        {parsedLink.transactionId && (
                          <span>
                            Txn <code>{parsedLink.transactionId}</code>
                          </span>
                        )}
                        {parsedLink.note && (
                          <span>
                            Note <code>{parsedLink.note}</code>
                          </span>
                        )}
                      </div>
                    )}
                  </>
                ))}
              {linkMismatch && (
                <p className="quick-link-error">
                  This link is for {linkTargetLabel}. Switch the app tab to{' '}
                  {linkTargetLabel}, or paste a generic upi://pay link.
                </p>
              )}
            </div>
          )}

          <div className="quick-pay-bottom">
            <label className="quick-field quick-bank-field">
              <span>Bank account</span>
              <select
                value={String(selectedOption?.value ?? '')}
                onChange={(event) =>
                  setBankValues({
                    ...bankValues,
                    [appKey]: event.target.value
                  })
                }
              >
                {options.map((option) => (
                  <option key={String(option.value)} value={String(option.value)}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            {tracksSecrets && selectedOption && (
              <div className="quick-field quick-pin-field">
                <span>Bank PIN</span>
                <BankPinBox
                  secretRef={secretRef}
                  knownSecrets={knownSecrets}
                  secretChoices={secretChoices}
                  onSelectSecret={(nextRef) => {
                    if (!macro || !selectedOption) return
                    onUpdatePin(
                      macro,
                      'bank',
                      String(selectedOption.value),
                      nextRef
                    )
                  }}
                  fieldLabel="Bank account"
                  optionLabel={selectedOption.label}
                  draft={draft}
                  onDraft={(value) => {
                    if (!secretRef) return
                    setPinDrafts({ ...pinDrafts, [secretRef]: value })
                  }}
                  onSave={() => {
                    if (secretRef && onSaveSecret(secretRef, draft.trim())) {
                      setPinDrafts({ ...pinDrafts, [secretRef]: '' })
                    }
                  }}
                />
              </div>
            )}

            <button
              type="submit"
              className="btn btn-primary quick-pay-submit"
              disabled={!canPay}
            >
              Pay now
            </button>
          </div>

          <p className="quick-pay-note">
            {!online
              ? 'The selected device is offline.'
              : disabled
                ? 'Another macro is running on this device.'
                : usingLink && !linkInput.trim()
                  ? 'Paste a UPI payment link to enable quick pay.'
                  : usingLink && parsedLink.error
                    ? 'Fix the UPI payment link to enable quick pay.'
                    : linkMismatch
                      ? 'Switch to the app matching the pasted link.'
                      : tracksSecrets && !pinReady
                        ? 'Save the selected bank PIN to enable quick pay.'
                        : `Runs ${macro.name}${
                      effectiveLink && effectiveLink !== 'upi://pay'
                        ? ` · app link ${effectiveLink}`
                        : ''
                    } · opens the Runs page with live view.`}
          </p>
        </form>
          )}
        </div>
      </details>
    </section>
  )
}

function RecordedLastText({
  last,
  hasRecording,
  secrets,
  onSaveSecret
}: {
  last: { app: string; text: string; secret: boolean } | null
  hasRecording: boolean
  secrets: SecretInfo[]
  onSaveSecret: (name: string, value: string) => boolean
}) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [savedName, setSavedName] = useState<string | null>(null)
  const trimmed = name.trim()
  const existing = !!trimmed && secrets.some((secret) => secret.name === trimmed)
  const canSave = !!last && !!trimmed && !existing

  const openForm = () => {
    const common = ['upi-pin', 'upi-pin-2', 'upi-pin-3']
    const suggestion =
      common.find(
        (ref) => !secrets.some((secret) => secret.name === ref)
      ) ?? ''
    setName(suggestion)
    setSavedName(null)
    setOpen(true)
  }

  const save = () => {
    if (!last || !canSave) return
    if (onSaveSecret(trimmed, last.text)) {
      setSavedName(trimmed)
      setOpen(false)
      setName('')
    }
  }

  return (
    <div className="recorder-quote recorded-quote">
      <div className="recorded-quote-head">
        <span className="quote-label">Last text entered</span>
        {last && !open && (
          <button
            type="button"
            className="btn btn-ghost btn-small recorded-secret-button"
            onClick={openForm}
          >
            <Icon name="secrets" size={15} />
            Save as secret
          </button>
        )}
      </div>
      {last ? (
        <>
          <span className="quote-app">
            {last.app}
            {last.secret ? ' · masked' : ''}
          </span>
          <blockquote>“{last.text}”</blockquote>
        </>
      ) : (
        <blockquote className="quote-empty">
          {hasRecording
            ? 'Nothing typed in this recording.'
            : 'Select a recorded macro.'}
        </blockquote>
      )}
      {open && last && (
        <div className="recorded-secret-form">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                save()
              } else if (event.key === 'Escape') {
                setOpen(false)
                setName('')
              }
            }}
            placeholder="Secret name (e.g. upi-pin)"
            aria-label="Secret name"
            autoFocus
          />
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={!canSave}
            onClick={save}
          >
            Save
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-small"
            onClick={() => {
              setOpen(false)
              setName('')
            }}
          >
            Cancel
          </button>
          {existing && (
            <span className="recorded-secret-hint">
              A secret named “{trimmed}” already exists.
            </span>
          )}
        </div>
      )}
      {savedName && !open && (
        <div className="recorded-secret-saved">
          Saved as <code>{savedName}</code>
        </div>
      )}
    </div>
  )
}

function MacroEditorPanel({
  draft,
  error,
  dirty,
  onDraft,
  onSave,
  onClose
}: {
  draft: string
  error: string | null
  dirty?: boolean
  onDraft: (value: string) => void
  onSave: () => void
  onClose: () => void
}) {
  return (
    <div className="macro-editor-panel">
      <div className="editor-head">
        <h3>
          JSON definition
          {dirty && <span className="editor-dirty"> · unsaved</span>}
        </h3>
        <div className="panel-actions">
          <button className="btn btn-ghost btn-small" onClick={onClose}>
            Close
          </button>
          <button className="btn btn-primary btn-small" onClick={onSave}>
            Save macro
          </button>
        </div>
      </div>
      {error && <p className="error">{error}</p>}
      <textarea
        value={draft}
        onChange={(event) => onDraft(event.target.value)}
        spellCheck={false}
      />
    </div>
  )
}

function MacroRow({
  macro,
  appLabel,
  secrets,
  disabled,
  selected,
  onSelect,
  onRun,
  onEdit,
  onDelete,
  onSaveSecret,
  onSelectPin
}: {
  macro: Macro
  appLabel: (pkg?: string | null) => string
  secrets: SecretInfo[]
  disabled: boolean
  selected?: boolean
  onSelect?: () => void
  onRun: (macro: Macro, params: Record<string, string>) => void
  onEdit: (macro: Macro) => void
  onDelete: (macro: Macro) => void
  onSaveSecret: (name: string, value: string) => boolean
  onSelectPin: (
    paramKey: string,
    optionValue: string,
    secretRef: string
  ) => void
}) {
  const paramEntries = Object.entries(macro.params ?? {})
  const keys = paramEntries.map(([key]) => key)
  const [values, setValues] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {}
    for (const [key, param] of paramEntries) {
      initial[key] = initialParamValue(param)
    }
    return initial
  })
  const [pinDrafts, setPinDrafts] = useState<Record<string, string>>({})

  useEffect(() => {
    setValues((previous) => {
      const next: Record<string, string> = {}
      let changed = false
      for (const [key, param] of Object.entries(macro.params ?? {})) {
        const current = previous[key]
        const valid =
          current !== undefined &&
          (param.type !== 'select' ||
            !param.options?.length ||
            param.options.some(
              (option) => String(option.value) === String(current)
            ))
        next[key] = valid ? current : initialParamValue(param)
        if (!valid) changed = true
      }
      if (Object.keys(previous).length !== keys.length) changed = true
      return changed || Object.keys(next).length !== Object.keys(previous).length
        ? next
        : previous
    })
    // Only re-initialise when the macro's parameter schema changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [macro.id, JSON.stringify(macro.params ?? {})])

  const knownSecrets = new Set(secrets.flatMap((secret) => [secret.name, secret.id]))

  const requiredCount = paramEntries.filter(([, param]) => param.required).length
  const hasParams = paramEntries.length > 0

  return (
    <div
      className={`macro-row${selected ? ' selected' : ''}${
        onSelect ? ' selectable' : ''
      }`}
      title={`Macro ID: ${macro.id}`}
      onClick={onSelect}
      aria-current={selected ? 'true' : undefined}
    >
      <div className="macro-card-head">
        <div className="macro-main">
          <div className="macro-title">
            <h3>{macro.name}</h3>
            {macro.maxAmount != null && (
              <span className="macro-chip macro-chip-warn">
                Max ₹{macro.maxAmount}
              </span>
            )}
          </div>
          <div className="macro-meta">
            {selected && (
              <span className="macro-chip macro-chip-selected">Selected</span>
            )}
            {macro.recorded && (
              <span className="macro-chip macro-chip-recorded">Recorded</span>
            )}
            <span className="macro-chip">
              {macro.appPackage ? appLabel(macro.appPackage) : 'Any app'}
            </span>
            <span className="macro-chip">{macro.steps.length} steps</span>
          </div>
        </div>
        <div className="macro-actions">
          {!hasParams && (
            <button
              className="btn btn-ink btn-small"
              onClick={() => onRun(macro, values)}
              disabled={disabled}
            >
              Run
            </button>
          )}
          <button className="btn btn-ghost btn-small" onClick={() => onEdit(macro)}>
            Edit
          </button>
          <button className="btn btn-ghost btn-small" onClick={() => onDelete(macro)}>
            Delete
          </button>
        </div>
      </div>
      {hasParams && (
        <details className="macro-run-options">
          <summary>
            <span>Configure &amp; run</span>
            <span className="macro-run-summary-hint">
              {paramEntries.length} {paramEntries.length === 1 ? 'field' : 'fields'}
              {requiredCount > 0 ? ` · ${requiredCount} required` : ''}
            </span>
          </summary>
          <div className="params">
            {paramEntries.map(([key, param]) => {
              const label = paramLabel(key, param)
              const value = values[key] ?? ''
              const options = param.options ?? []
              if (param.type === 'select' && options.length > 0) {
                const selected =
                  options.find(
                    (option) => String(option.value) === String(value)
                  ) ?? options[0]
                const secretRef = selected.secretRef?.trim() ?? ''
                const tracksSecrets = options.some((option) => !!option.secretRef)
                const secretChoices = pinSecretChoices(secrets, secretRef)
                const draft = secretRef ? pinDrafts[secretRef] ?? '' : ''
                return (
                  <div className="param-field param-field-wide" key={key}>
                    <label className="param">
                      <span>
                        {label}
                        {param.required && <i className="param-required">*</i>}
                      </span>
                      <select
                        className="param-select"
                        value={String(selected.value)}
                        onChange={(event) =>
                          setValues({ ...values, [key]: event.target.value })
                        }
                      >
                        {options.map((option) => (
                          <option
                            key={String(option.value)}
                            value={String(option.value)}
                          >
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    {selected.description && (
                      <span className="param-help">{selected.description}</span>
                    )}
                    {tracksSecrets && (
                      <BankPinBox
                        secretRef={secretRef}
                        knownSecrets={knownSecrets}
                        secretChoices={secretChoices}
                        onSelectSecret={(nextRef) =>
                          onSelectPin(key, String(selected.value), nextRef)
                        }
                        fieldLabel={label}
                        optionLabel={selected.label}
                        draft={draft}
                        onDraft={(next) => {
                          if (!secretRef) return
                          setPinDrafts({ ...pinDrafts, [secretRef]: next })
                        }}
                        onSave={() => {
                          if (secretRef && onSaveSecret(secretRef, draft.trim())) {
                            setPinDrafts({ ...pinDrafts, [secretRef]: '' })
                          }
                        }}
                      />
                    )}
                  </div>
                )
              }
              return (
                <div className="param-field" key={key}>
                  <label className="param">
                    <span>
                      {label}
                      {param.required && <i className="param-required">*</i>}
                    </span>
                    <input
                      type={param.type === 'number' ? 'number' : 'text'}
                      inputMode={param.type === 'number' ? 'decimal' : undefined}
                      step={param.type === 'number' ? 'any' : undefined}
                      placeholder={param.placeholder}
                      value={value}
                      onChange={(event) =>
                        setValues({ ...values, [key]: event.target.value })
                      }
                    />
                  </label>
                  {param.description && (
                    <span className="param-help">{param.description}</span>
                  )}
                </div>
              )
            })}
          </div>
          <div className="macro-run-bar">
            <button
              className="btn btn-primary btn-small"
              onClick={() => onRun(macro, values)}
              disabled={disabled}
            >
              Run macro
            </button>
            <span className="macro-run-hint">
              Runs on the selected device and opens the live run.
            </span>
          </div>
        </details>
      )}
    </div>
  )
}

function RecorderPanel({
  recording,
  events,
  appLabel,
  sessionLabel,
  ownerName,
  canStop,
  onStop,
  onClear,
  onDraft
}: {
  recording: boolean
  events: RecordEvent[]
  appLabel: (pkg?: string | null) => string
  sessionLabel: string | null
  ownerName?: string
  canStop?: boolean
  onStop: () => void
  onClear: () => void
  onDraft: () => void
}) {
  const [textOnly, setTextOnly] = useState(false)
  const normalized = useMemo(() => normalizeRecordEvents(events), [events])
  const labelFor = (event: RecordEvent) =>
    event.appLabel ?? (event.app?.includes('settings') ? 'Settings' : appLabel(event.app))

  const lastText = normalized.find(
    (event) => event.type === 'text' && !event.redacted && (event.text?.length ?? 0) > 0
  )

  const visibleEvents = textOnly
    ? normalized.filter((event) => event.type === 'text')
    : normalized

  const typedEntries: Array<{ key: string; app: string; text: string; ts: number }> = []
  const seenText = new Set<string>()
  for (const event of normalized) {
    if (event.type !== 'text' || event.redacted) continue
    const text = event.text ?? ''
    if (!text) continue
    const key =
      event.segment ??
      `${event.app ?? ''}:${event.viewId ?? event.className ?? ''}:${event.ts}`
    if (seenText.has(key)) continue
    seenText.add(key)
    typedEntries.push({ key, app: labelFor(event), text, ts: event.ts })
  }

  const copyTyped = async () => {
    if (typedEntries.length === 0) return
    try {
      await navigator.clipboard.writeText(
        typedEntries.map((entry) => `${entry.app}: ${entry.text}`).join('\n')
      )
    } catch {
      // Clipboard access can be denied; the list is still visible.
    }
  }

  return (
    <section className="panel recorder-panel">
      <div className="panel-head">
        <div>
          <h2>Recorder</h2>
          <span className="panel-sub">
            {recording
              ? `Listening · ${sessionLabel ?? 'session'}${
                  ownerName && !canStop ? ` · ${ownerName}` : ''
                }`
              : 'Idle · no session'}
          </span>
        </div>
        <div className="panel-actions">
          {recording && canStop !== false && (
            <button className="btn btn-alert" onClick={onStop}>
              {sessionLabel ? 'Stop & save' : 'Stop recording'}
            </button>
          )}
          <button
            className="btn btn-ghost"
            onClick={onClear}
            disabled={events.length === 0}
          >
            Clear
          </button>
          <button
            className={`btn btn-ghost ${textOnly ? 'is-active' : ''}`}
            onClick={() => setTextOnly((value) => !value)}
          >
            {textOnly ? 'All events' : 'Text only'}
          </button>
          <button
            className="btn btn-ink"
            onClick={onDraft}
            disabled={events.length === 0}
          >
            Draft macro
          </button>
        </div>
      </div>

      {!recording && (
        <div className="recorder-note">
          <span className="note-label">Note</span>
          <p>
            Press <strong>●</strong> on an app to start a passive recording.
            Open the app yourself; recording stops when you leave it. Finished
            recordings appear under <strong>Recorded</strong> for this device.
          </p>
        </div>
      )}

      {sessionLabel && recording && (
        <div className="recording-banner">
          <span className="rec-dot" />
          <span>
            Recording <strong>{sessionLabel}</strong>
            {ownerName && canStop === false ? ` · ${ownerName}` : ''}
          </span>
          <span className="banner-hint">
            {canStop === false
              ? `${ownerName ?? 'Another admin'} owns this recording (view only).`
              : 'Leave the app or stop & save.'}
          </span>
        </div>
      )}

      <div className="recorder-quote">
        <span className="quote-label">Last text entered</span>
        {lastText ? (
          <>
            <span className="quote-app">{labelFor(lastText)}</span>
            <blockquote>“{lastText.text}”</blockquote>
          </>
        ) : (
          <blockquote className="quote-empty">Nothing typed yet.</blockquote>
        )}
      </div>

      <div className="recorder-grid">
        <div className="recorder-side">
          <div className="list-head">
            <h3>Typed text</h3>
            <button
              className="btn btn-ghost btn-small"
              onClick={copyTyped}
              disabled={typedEntries.length === 0}
            >
              Copy all
            </button>
          </div>
          <div className="typed-list">
            {typedEntries.map((entry) => (
              <div className="typed-row" key={entry.key}>
                <span className="typed-list-app">{entry.app}</span>
                <span className="typed-time">
                  {new Date(entry.ts).toLocaleTimeString()}
                </span>
                <code>{entry.text}</code>
              </div>
            ))}
            {typedEntries.length === 0 && (
              <p className="empty">No text entered yet.</p>
            )}
          </div>
        </div>

        <div className="recorder-main">
          <div className="record-events">
            {visibleEvents.map((event, index) => (
              <div className={`record-event ${event.type}`} key={`${event.ts}-${index}`}>
                <span className="record-time">
                  {new Date(event.ts).toLocaleTimeString()}
                </span>
                <span className="record-app">{labelFor(event)}</span>
                <span className="record-type">{event.type}</span>
                <span className="record-body">
                  {event.type === 'text' &&
                    (event.redacted
                      ? '•••• (redacted)'
                      : `${event.text ?? ''}${event.delta ? `  (+${event.delta})` : ''}`)}
                  {event.type === 'tap' && `tapped ${event.label ?? 'element'}`}
                  {event.type === 'scroll' && 'scrolled'}
                  {event.type === 'window' && `opened ${event.activity ?? 'window'}`}
                </span>
              </div>
            ))}
            {visibleEvents.length === 0 && (
              <p className="empty">
                {textOnly
                  ? 'No text events yet.'
                  : 'Events will appear here while recording.'}
              </p>
            )}
          </div>
          <p className="hint">
            {textOnly
              ? 'Showing text events only.'
              : 'Masked bullet fields are cleaned; OS-marked password fields are redacted.'}
          </p>
        </div>
      </div>
    </section>
  )
}

function RunsPanel({
  runs,
  selectedId,
  liveSnapshot,
  onSelect
}: {
  runs: RunRecord[]
  selectedId: string | null
  liveSnapshot: SnapshotMessage | null
  onSelect: (id: string) => void
}) {
  const selected = runs.find((run) => run.id === selectedId) ?? runs[0]
  const live =
    selected && liveSnapshot?.runId === selected.id ? liveSnapshot : null

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Run reports</h2>
          <span className="panel-sub">{runs.length} recent</span>
        </div>
      </div>

      <div className="run-layout">
        <div className="run-list">
          {runs.map((run) => (
            <button
              key={run.id}
              className={`run-row ${selected?.id === run.id ? 'selected' : ''}`}
              onClick={() => onSelect(run.id)}
            >
              <span className="run-row-top">
                <RunStatusBadge status={run.status} />
                <span className="run-name">{run.macroName}</span>
              </span>
              <span className="run-meta">
                {run.steps.length} steps
                {run.ownerName ? ` · ${run.ownerName}` : ''} ·{' '}
                {new Date(run.startedAt).toLocaleTimeString()}
              </span>
            </button>
          ))}
          {runs.length === 0 && (
            <p className="empty">No runs yet. Run a macro from the Macros tab.</p>
          )}
        </div>

        <div className="run-detail">
          {selected ? (
            <RunReport run={selected} liveSnapshot={live} />
          ) : (
            <div className="editor-placeholder">
              <span>Select a run</span>
              <small>to inspect its steps.</small>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}

function RunStatusBadge({ status }: { status: RunRecord['status'] }) {
  const className =
    status === 'success'
      ? 'controllable'
      : status === 'failed'
        ? 'blocked'
        : 'partial'
  return <span className={`verdict ${className}`}>{status}</span>
}

function RunReport({
  run,
  liveSnapshot
}: {
  run: RunRecord
  liveSnapshot: SnapshotMessage | null
}) {
  const duration = (run.finishedAt ?? Date.now()) - run.startedAt
  const running = run.status === 'running'
  const showDeviceView = running || !!liveSnapshot
  const frame = liveSnapshot

  return (
    <div className="run-report">
      <div className="run-report-head">
        <div>
          <h3>{run.macroName}</h3>
          <span className="panel-sub">
            {run.deviceId}
            {run.ownerName ? ` · by ${run.ownerName}` : ''} ·{' '}
            {(duration / 1000).toFixed(1)}s ·{' '}
            {new Date(run.startedAt).toLocaleString()}
          </span>
        </div>
        <RunStatusBadge status={run.status} />
      </div>

      {run.error && <p className="error run-error">{run.error}</p>}

      <div className={`run-live-grid ${showDeviceView ? '' : 'no-view'}`}>
        {showDeviceView && (
          <section className="run-device-view" aria-label="Live device view">
            <div className="run-device-head">
              <h4>Live device</h4>
              {running ? (
                <span className="live-tag run-live-tag">
                  <span className="live-dot" />
                  Live
                </span>
              ) : (
                <span className="live-tag">Final frame</span>
              )}
            </div>
            <div className="run-device-body">
              {frame && !frame.error ? (
                <>
                  <div className="monitor run-monitor">
                    <div className="screen-chrome">
                      <span className="chrome-pkg">
                        <span className="live-dot" />
                        {frame.pkg ?? 'unknown'}
                      </span>
                      <span>
                        {frame.w}×{frame.h}
                      </span>
                    </div>
                    <div
                      className="snapshot"
                      style={{ aspectRatio: `${frame.w} / ${frame.h}` }}
                    >
                      {frame.image && (
                        <img
                          src={`data:image/webp;base64,${frame.image}`}
                          alt="Live device screen"
                        />
                      )}
                    </div>
                  </div>
                  {frame.secure && (
                    <p className="hint secure-hint run-view-hint">
                      Android blocked this screenshot (FLAG_SECURE).
                    </p>
                  )}
                </>
              ) : (
                <div className="run-view-empty">
                  {frame?.error
                    ? frame.error
                    : running
                      ? 'Waiting for a live frame from the device…'
                      : 'No live frame was captured for this run.'}
                </div>
              )}
            </div>
          </section>
        )}

        <div className="run-steps">
          {run.steps.map((step) => (
            <div className="run-step" key={step.i}>
              <span className="index">
                #{String(step.i + 1).padStart(2, '0')}
              </span>
              <div className="element-main">
                <div className="step-line">
                  <span className="step-op">{step.op}</span>
                  <span className={`step-status ${step.status}`}>{step.status}</span>
                </div>
                {step.error && <div className="error small">{step.error}</div>}
                {step.detail && (
                  <div className="step-detail">{step.detail}</div>
                )}
                {step.snapshot?.image && (
                  <details>
                    <summary>
                      checkpoint · {step.snapshot.w}×{step.snapshot.h}
                    </summary>
                    <img
                      className="checkpoint"
                      src={`data:image/webp;base64,${step.snapshot.image}`}
                      alt="checkpoint"
                    />
                  </details>
                )}
              </div>
              <span className="step-ms">{step.ms ? `${step.ms} ms` : '—'}</span>
            </div>
          ))}
          {run.steps.length === 0 && <p className="empty">Waiting for steps…</p>}
        </div>
      </div>
    </div>
  )
}

function SecretsPanel({
  secrets,
  revealed,
  name,
  value,
  onName,
  onValue,
  onSave,
  onDelete,
  onReveal,
  onHide
}: {
  secrets: SecretInfo[]
  revealed: Record<string, string>
  name: string
  value: string
  onName: (value: string) => void
  onValue: (value: string) => void
  onSave: () => void
  onDelete: (id: string) => void
  onReveal: (id: string) => void
  onHide: (id: string) => void
}) {
  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Secrets</h2>
          <span className="panel-sub">{secrets.length} stored</span>
        </div>
      </div>

      <p className="hint secret-hint">
        Values are encrypted at rest and hidden by default. Reference one from a
        step with <code>"secretRef": "name"</code>, or click the eye button to
        reveal a saved value.
      </p>

      <div className="secret-form">
        <label className="secret-field">
          <span>Name</span>
          <input
            value={name}
            onChange={(event) => onName(event.target.value)}
            placeholder="upi-pin"
          />
        </label>
        <label className="secret-field">
          <span>Value</span>
          <input
            value={value}
            onChange={(event) => onValue(event.target.value)}
            placeholder="Enter secret value"
            type="password"
          />
        </label>
        <button
          className="btn btn-ink"
          onClick={onSave}
          disabled={!name.trim() || !value}
        >
          Save secret
        </button>
      </div>

      <div className="secret-list">
        <div className="list-head">
          <h3>Stored references</h3>
          <span className="panel-sub">encrypted at rest</span>
        </div>
        {secrets.map((secret) => {
          const shown = revealed[secret.id]
          const isRevealed = shown !== undefined
          return (
            <div className="secret-row" key={secret.id}>
              <div className="secret-main">
                <span className="secret-name">{secret.name}</span>
                {isRevealed ? (
                  <code className="secret-value revealed">{shown}</code>
                ) : (
                  <span className="secret-value masked" aria-label="Hidden value">
                    ••••••••
                  </span>
                )}
              </div>
              <span className="secret-meta">
                {new Date(secret.createdAt).toLocaleString()}
              </span>
              <div className="secret-actions">
                <button
                  className="btn btn-ghost btn-small secret-eye"
                  onClick={() =>
                    isRevealed ? onHide(secret.id) : onReveal(secret.id)
                  }
                  aria-label={
                    isRevealed
                      ? `Hide ${secret.name}`
                      : `View ${secret.name}`
                  }
                  title={isRevealed ? 'Hide value' : 'View value'}
                >
                  <Icon name={isRevealed ? 'eye-off' : 'eye'} size={16} />
                  {isRevealed ? 'Hide' : 'View'}
                </button>
                <button
                  className="btn btn-ghost btn-small"
                  onClick={() => onDelete(secret.id)}
                >
                  Delete
                </button>
              </div>
            </div>
          )
        })}
        {secrets.length === 0 && <p className="empty">No secrets yet.</p>}
      </div>
    </section>
  )
}

function GridOverlay({ onTap }: { onTap: (x: number, y: number) => void }) {
  const cols = 6
  const rows = 10
  return (
    <>
      {Array.from({ length: cols * rows }).map((_, index) => {
        const col = index % cols
        const row = Math.floor(index / cols)
        return (
          <button
            key={index}
            className="grid-cell"
            style={{
              left: `${(col / cols) * 100}%`,
              top: `${(row / rows) * 100}%`,
              width: `${100 / cols}%`,
              height: `${100 / rows}%`
            }}
            onClick={() => onTap((col + 0.5) / cols, (row + 0.5) / rows)}
          >
            <span>{index + 1}</span>
          </button>
        )
      })}
    </>
  )
}
