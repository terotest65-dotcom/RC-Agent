# RC-app — Remote Control for Android

An internal tool to run predefined macros on Android devices from a web panel:
launch an app, execute a macro, and get a report with checkpoint screenshots.
A numbered-screenshot console is available for debugging and repair.

> **Status:** design locked. See
> [`docs/step-control-design.md`](docs/step-control-design.md).

## Scope (v1)

- **Targets:** WhatsApp, Google Pay, PhonePe, Paytm, Chrome, Settings — each
  admitted only after the **capability probe**. No real payments.
- **Devices:** 1–5 remote phones, Android 13+. Device Owner optional (QR or ADB),
  and everything must also work without it.
- **Mode:** fully automatic and on demand; human fallback for OTPs and macro repair.
- **OTP:** real OTPs on dedicated test accounts; SMS/notification capture + manual fallback.
- **Admin:** web panel only; no live video (screenshot per step).

## Approach

| Layer | Plan |
|---|---|
| Android agent | Kotlin — `AccessibilityService` tree + `takeScreenshot` + actions |
| Execution | On-device macro engine with preflight, assertions, offline buffering |
| Recording | Capture taps/text/scroll + screen/app context; no hardware keys in v1 |
| Transport | Single WebSocket relay (WSS); `specialUse` foreground service |
| Backend | Node.js/TypeScript relay; JSON macros/secrets, in-memory device state |
| Admin | Vite + React dashboard — login, device picker, macro editor, reports |

Optional later: an ADB-based lab controller for devices on a bench.

## Documents

- [**Design (current)**](docs/step-control-design.md) — decisions, architecture,
  macros, OTP, recorder, protocol, roadmap.
- [Original options report](docs/remote-control-report.md) — the earlier
  live-streaming exploration; kept for reference.

## Getting started

The Android agent scaffold is in [`android/`](android/). Build it with:

```bash
cd android
./gradlew :app:assembleDebug
```

See [`android/README.md`](android/README.md) for install, enrollment,
accessibility, release builds, and Device Owner setup. The app is a WebView
shell with a foreground service; remote control happens in the admin panel.

### Device enrollment

The app is WebView-only and runs a first-launch setup flow: enable accessibility
from a dialog, grant notification/SMS/phone/call permissions, then the
foreground agent starts and connects. Operator name and phone number are
optional labels that can be added later. The device appears in the admin list
without approval. After setup, the app opens on the operator page; the top-right
**Status** indicator shows the agent connection state and opens relay,
accessibility, notification, SMS/phone, battery, and Device Owner status.

### Phase 1 relay + web console

```bash
cd web && npm install && npm run build
cd ../server && npm install && npm start
# open http://localhost:8787/
```

Open <http://localhost:8787/> and sign in with `RC_ADMIN_PASSWORD` (dev default
`admin`). The agent uses a hardcoded relay URL and shared `RC_DEVICE_TOKEN`;
debug builds default to the emulator, release builds require
`-PrcRelayUrl=wss://…/ws -PrcDeviceToken=…`. See
[`server/README.md`](server/README.md), [`web/README.md`](web/README.md), and
[`android/README.md`](android/README.md).

### Multiple admins

Several admin panels (2–3+) can stay connected to one relay at the same time.
Each connection is assigned a temporary label (`Admin 1`, `Admin 2`, …) shown
in the panel's sidebar and header. Command results are routed only to the admin
who sent the command, while shared state (snapshots, run progress, recordings,
presence) is broadcast to everyone with attribution in the Activity drawer.

The relay guards shared-device operations:

- one active recording per device, owned by the admin who started it; only the
  owner can stop it, and a disconnect auto-stops and saves it
- one active macro run per device, owned by its starter
- OTP/verification prompts are owned by the run starter; other admins can take
  over if the owner goes offline, and resolved prompts clear for everyone
- macro saves use optimistic locking (`updatedAt`); a stale save is rejected
  and a dirty JSON draft is never overwritten by another admin's save
- late joiners receive active recordings, pending prompts, runs, macros, and
  secrets immediately on connect

### Phase 2: macros, runs, recorder

The web panel is a clean light dashboard — a sidebar with section navigation
and device cards, a sticky topbar, readable status cards, large buttons, and a
right-side activity drawer:

- **Control** — apps, snapshot with hotspots, tap/type/scroll, **Back**,
  **Home**, and **Black screen** buttons. The black screen is a toggleable
  full-screen overlay that does not pause or interrupt the foreground app or
  background work, a composer that types into the focused field on the device
  (`Insert` = set text, `Insert + Enter` = set text and press the IME enter key),
  plus **Wake**, **Lock**, and **Unlock** actions and a **Device unlock** panel.
  Wake works while the screen is off. Lock uses `GLOBAL_ACTION_LOCK_SCREEN`.
  Unlock dismisses a swipe/no-security keyguard,
  and for a secure lock it can enter a PIN, password, or pattern stored on the
  device — PIN keypads are tapped with accessibility gestures, password fields
  are filled with set-text, and patterns are traced through the 3×3 dots. Device
  Owner only disables a keyguard that has no credential set. Without a stored
  credential, a secure lock still has to be entered on the device.
- **Device unlock enrollment** — after setup completes on a secure device with
  no stored credential, the credentials page opens automatically. It is also
  available from the one-time notification after the first manual unlock, the
  app's status sheet, and the panel's **Open enrollment** button (useful when
  the wrong credential was saved). The screen shows the detected input in the
  centre and the other types as faint links at the bottom. On a fresh setup the
  type can be unknown until the device is locked and unlocked once; the page
  re-checks on resume, or choose the type at the bottom. The credential is
  stored with the Keystore key and never travels through the relay. The same
  credential can also be entered from the panel.
- **App unlock** — targets the foreground app. It taps the device's
  “Use password/PIN/pattern/screen lock” option when an app lock offers
  biometrics, then enters a per-app credential if one is stored, otherwise the
  device unlock credential. MIUI/POCO App lock uses the device credential, so
  the per-app field can stay empty.
- **Notify** — compose an app name, title, message, and optional subtitle
  with **Sound** and **Vibration** toggles, then press **Notify device** to
  post a heads-up notification card to the phone's notification shade. The
  result is shown in the panel and the send is recorded in Activity.
- **Phone** — SIM details and numbers, inbox messages with a compact **Money**
  band for the latest debit/credit/balance SMS, direct SMS sending, and
  carrier-USSD call forwarding (all calls, no answer, busy, unreachable, or a
  raw code). Requires the phone/SMS permissions on the agent.
- **Macros** — JSON macro editor, parameters, save/delete, run. A **Quick UPI
  pay** panel selects PhonePe, Google Pay, or Paytm and opens the app with
  payee and amount prefilled via app-specific UPI schemes (`phonepe://pay`,
  `tez://upi/pay`, `paytmmp://pay`) or the generic `upi://pay` fallback
  (`openUri` step), then enters the selected bank's saved PIN. Quick UPI pay
  can also parse a pasted `upi://pay` or app-specific payment link instead of
  filling in the UPI ID, payee, and amount fields. The existing
  navigation-based payment macros remain available. App-level PIN
  screens use an `enterPin` step with a `secretRef`; it taps a labeled keypad
  or fills a text field without exposing the PIN in the run report. Use
  `submit: false` for UPI screens that advance after the last digit, and
  `submit: true` when the screen has a separate submit/check button. Add
  `appUnlock` after `launch` to handle an app-lock prompt; it is a no-op when
  the app is already unlocked. A selector's `index` picks the Nth match
  (1-based) and accepts a `{{param}}`, so a macro can choose the first or second
  account from a list. A `select` parameter gives the operator a dropdown of
  named options; the built-in UPI macros share three bank PIN secrets across
  all apps — `upi-pin`, `upi-pin-2`, and `upi-pin-3`. A `PIN secret` selector
  on the macro page lets each bank option use any saved secret, shows whether
  it is saved, and lets operators save a missing PIN inline. `enterPin` steps
  reference it with `"secretRef": "{{bank.secretRef}}"`. Set `ignoreCase` for labels that change case between
  screens, `descContains` for labels exposed as content descriptions, and
  `optional: true` on a best-effort step so it can be skipped.
- **Recorder** — passive per-app recording: click **Record** on an app, then
  open that app on the device yourself. Leaving the app or pressing
  **Stop & save** saves the macro. Live text/tap/scroll feed, text-only
  filter, typed-text list with copy-all. Finished recordings go to the
  separate **Recorded** section and are scoped to the device that recorded
  them; saved macros stay under **Macros**. The Recorded section includes a
  **Typed text** column extracted from the recorded `setText` steps, with
  copy-all.
- **Runs** — run history with per-step status, timing, errors, and checkpoint
  screenshots. An active run also shows a live device view that streams frames
  from the phone beside the steps; frames pause while a PIN/secret step runs.
- **Secrets** — encrypted values for `secretRef` steps, hidden by default with
  a per-row eye button to reveal.

A sample macro **Settings — open Network & internet** is seeded by the relay.
Macros persist in `server/data/macros.json`.

### Phase 3: OTP, secrets, grid, drafts

- **OTP:** notification and SMS OTPs are captured on-device; `waitForOtp` consumes
  one. If none arrives, the admin panel shows an OTP prompt and the operator can
  type it.
- **Secrets:** add named secrets in the **Secrets** tab; use
  `"secretRef": "name"` in a `setText` step. Values are encrypted at rest,
  hidden by default, and revealed on demand with the eye button in Secrets.
- **Grid:** toggle **Grid** in the snapshot panel for a 6×10 coordinate grid.
- **Draft macro:** record a session in **Recorder**, then click **Draft macro**
  to get an editable macro skeleton.
- **Per-app recording:** click **Record** on an app row, then open the app on
  the device yourself and use it. Leaving the app or clicking **Stop & save**
  saves the macro automatically to **Macros**.


## Deployment

Full VPS/Coolify and signed-APK instructions are in
[**deployment_guide.md**](deployment_guide.md). Additional hardening notes are
in [`docs/production.md`](docs/production.md). The relay now has a shared admin
password and shared device token; use strong values and TLS. Per-device tokens
are still the recommended next hardening step.

```bash
# local container check
RC_SECRET_KEY="$(openssl rand -base64 48)" \
RC_ADMIN_PASSWORD="a-long-password" \
RC_DEVICE_TOKEN="a-long-shared-device-token" \
docker compose up --build
```
