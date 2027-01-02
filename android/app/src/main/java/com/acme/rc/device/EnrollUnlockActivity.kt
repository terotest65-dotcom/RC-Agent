package com.acme.rc.device

import android.app.Activity
import android.app.KeyguardManager
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.graphics.Typeface
import android.os.Bundle
import android.text.InputType
import android.text.method.PasswordTransformationMethod
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import com.acme.rc.R
import com.acme.rc.accessibility.RcAccessibilityService
import com.acme.rc.admin.RcDeviceAdminReceiver
import com.acme.rc.agent.AgentService

/**
 * Local, explicit enrollment screen for the device unlock credential.
 *
 * PIN, pattern, and password are available as a segmented switcher above the
 * input. Detection is best-effort because Android has no public API for the
 * active credential type: the accessibility service learns it while the real
 * bouncer is visible, and the operator can explicitly lock and unlock once to
 * reveal it. The credential is confirmed twice before being stored with the
 * Keystore key and never leaves the device.
 */
class EnrollUnlockActivity : Activity() {

    private lateinit var activeHint: TextView
    private lateinit var detectStatus: TextView
    private lateinit var detectAction: TextView
    private lateinit var typePin: TextView
    private lateinit var typePattern: TextView
    private lateinit var typePassword: TextView
    private lateinit var secretGroup: View
    private lateinit var patternGroup: View
    private lateinit var input: EditText
    private lateinit var show: CheckBox
    private lateinit var patternSequence: TextView
    private lateinit var patternPad: PatternPadView
    private lateinit var saveButton: Button
    private lateinit var error: TextView

    private var selectedType = LockType.UNKNOWN
    private var userSelectedType = false
    private var confirmationStep = 0
    private var pendingSecret: String? = null
    private var awaitingDetection = false
    private var leftForDetection = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.setFlags(
            WindowManager.LayoutParams.FLAG_SECURE,
            WindowManager.LayoutParams.FLAG_SECURE
        )
        setContentView(R.layout.activity_enroll_unlock)
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_HIDDEN)

        activeHint = findViewById(R.id.enroll_active_hint)
        detectStatus = findViewById(R.id.enroll_detect_status)
        detectAction = findViewById(R.id.enroll_detect_action)
        typePin = findViewById(R.id.enroll_type_pin)
        typePattern = findViewById(R.id.enroll_type_pattern)
        typePassword = findViewById(R.id.enroll_type_password)
        secretGroup = findViewById(R.id.enroll_secret_group)
        patternGroup = findViewById(R.id.enroll_pattern_group)
        input = findViewById(R.id.enroll_secret)
        show = findViewById(R.id.enroll_show)
        patternSequence = findViewById(R.id.enroll_pattern_sequence)
        patternPad = findViewById(R.id.enroll_pattern_pad)
        saveButton = findViewById(R.id.enroll_save)
        error = findViewById(R.id.enroll_error)

        typePin.setOnClickListener { chooseType(LockType.PIN) }
        typePattern.setOnClickListener { chooseType(LockType.PATTERN) }
        typePassword.setOnClickListener { chooseType(LockType.PASSWORD) }
        detectAction.setOnClickListener { detectFromLockScreen() }

        show.setOnCheckedChangeListener { _, checked ->
            input.transformationMethod = if (checked) {
                null
            } else {
                PasswordTransformationMethod.getInstance()
            }
            input.setSelection(input.text.length)
        }

        patternPad.onPatternChanged = { updatePatternHint(it) }
        findViewById<TextView>(R.id.enroll_pattern_clear).setOnClickListener {
            patternPad.clear()
            if (confirmationStep == 1 && selectedType == LockType.PATTERN) {
                updatePatternHint("")
            }
        }

        saveButton.setOnClickListener { save() }
        input.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_DONE) {
                save()
                true
            } else {
                false
            }
        }

        val detected = refreshDetection()
        selectType(detected.type)
    }

    override fun onResume() {
        super.onResume()
        val detected = refreshDetection()
        if (leftForDetection) {
            leftForDetection = false
            val wasAwaiting = awaitingDetection
            awaitingDetection = false
            if (detected.type != LockType.UNKNOWN) {
                userSelectedType = false
                if (detected.type != selectedType || confirmationStep != 0) {
                    resetConfirmation()
                    selectType(detected.type)
                }
                if (wasAwaiting) {
                    Toast.makeText(
                        this,
                        getString(R.string.enroll_detect_success, typeLabel(detected.type)),
                        Toast.LENGTH_SHORT
                    ).show()
                }
            } else if (wasAwaiting) {
                Toast.makeText(this, R.string.enroll_detect_failed, Toast.LENGTH_LONG).show()
            }
            return
        }
        if (!userSelectedType && confirmationStep == 0 &&
            detected.type != LockType.UNKNOWN && detected.type != selectedType
        ) {
            selectType(detected.type)
        }
    }

    override fun onDestroy() {
        pendingSecret = null
        input.setText("")
        super.onDestroy()
    }

    private fun refreshDetection(): LockTypeDetection {
        val keyguard = getSystemService(KeyguardManager::class.java)
        if (keyguard != null && !keyguard.isDeviceSecure) {
            detectStatus.text = getString(R.string.enroll_detect_no_secure_lock)
            detectAction.visibility = View.GONE
            return LockTypeDetection(LockType.UNKNOWN, LockTypeDetector.SOURCE_NONE)
        }
        detectAction.visibility = View.VISIBLE
        val detection = LockTypeDetector.detectDetailed(this)
        detectStatus.text = if (detection.type == LockType.UNKNOWN) {
            getString(R.string.enroll_detect_none)
        } else {
            getString(
                R.string.enroll_detect_status,
                typeLabel(detection.type),
                sourceLabel(detection.source)
            )
        }
        return detection
    }

    private fun detectFromLockScreen() {
        error.visibility = View.GONE
        val keyguard = getSystemService(KeyguardManager::class.java)
        if (keyguard != null && !keyguard.isDeviceSecure) {
            showDetectError(R.string.enroll_detect_no_secure_lock)
            return
        }
        resetConfirmation()
        if (selectedType != LockType.UNKNOWN) applyType(selectedType)

        var locked = RcAccessibilityService.instance
            ?.performGlobalActionByName("lock") == true
        if (!locked) {
            try {
                val dpm = getSystemService(DevicePolicyManager::class.java)
                val admin = ComponentName(this, RcDeviceAdminReceiver::class.java)
                if (dpm?.isAdminActive(admin) == true) {
                    dpm.lockNow()
                    locked = true
                }
            } catch (_: Throwable) {
                // Fall through to the error message.
            }
        }
        if (!locked) {
            showDetectError(R.string.enroll_detect_unavailable)
            return
        }
        awaitingDetection = true
        leftForDetection = true
    }

    private fun showDetectError(message: Int) {
        error.text = getString(message)
        error.visibility = View.VISIBLE
    }

    private fun chooseType(type: LockType) {
        userSelectedType = true
        val hadProgress = confirmationStep != 0 || pendingSecret != null
        resetConfirmation()
        if (type == selectedType && selectedType != LockType.UNKNOWN && !hadProgress) {
            applyType(type)
        } else {
            selectType(type)
        }
    }

    private fun selectType(type: LockType) {
        selectedType = type
        applyType(type)
        updateTypeChips()
        updateSaveState()
    }

    private fun resetConfirmation() {
        confirmationStep = 0
        pendingSecret = null
    }

    private fun applyType(type: LockType) {
        error.visibility = View.GONE
        saveButton.text = if (type == LockType.UNKNOWN) {
            getString(R.string.enroll_save)
        } else {
            getString(R.string.enroll_continue)
        }
        when (type) {
            LockType.PIN -> {
                secretGroup.visibility = View.VISIBLE
                patternGroup.visibility = View.GONE
                input.inputType = InputType.TYPE_CLASS_NUMBER or
                    InputType.TYPE_NUMBER_VARIATION_PASSWORD
                input.hint = getString(R.string.enroll_pin_hint)
                input.text.clear()
                show.isChecked = false
                activeHint.text = getString(R.string.enroll_pin_prompt)
            }
            LockType.PASSWORD -> {
                secretGroup.visibility = View.VISIBLE
                patternGroup.visibility = View.GONE
                input.inputType = InputType.TYPE_CLASS_TEXT or
                    InputType.TYPE_TEXT_VARIATION_PASSWORD
                input.hint = getString(R.string.enroll_password_hint)
                input.text.clear()
                show.isChecked = false
                activeHint.text = getString(R.string.enroll_password_prompt)
            }
            LockType.PATTERN -> {
                secretGroup.visibility = View.GONE
                patternGroup.visibility = View.VISIBLE
                input.text.clear()
                show.isChecked = false
                hideKeyboard()
                patternPad.clear()
                activeHint.text = getString(R.string.enroll_pattern_prompt)
                updatePatternHint("")
            }
            LockType.UNKNOWN -> {
                secretGroup.visibility = View.GONE
                patternGroup.visibility = View.GONE
                input.text.clear()
                show.isChecked = false
                hideKeyboard()
                activeHint.text = getString(R.string.enroll_choose_prompt)
            }
        }
    }

    private fun beginConfirmation() {
        val secret = currentSecret()
        pendingSecret = secret
        confirmationStep = 1
        error.visibility = View.GONE
        saveButton.text = getString(R.string.enroll_save)
        when (selectedType) {
            LockType.PIN -> {
                input.text.clear()
                activeHint.text = getString(R.string.enroll_pin_confirm_prompt)
            }
            LockType.PASSWORD -> {
                input.text.clear()
                activeHint.text = getString(R.string.enroll_password_confirm_prompt)
            }
            LockType.PATTERN -> {
                patternPad.clear()
                activeHint.text = getString(R.string.enroll_pattern_confirm_prompt)
                updatePatternHint("")
            }
            LockType.UNKNOWN -> Unit
        }
    }

    private fun currentSecret(): String = when (selectedType) {
        LockType.PATTERN -> patternPad.sequence
        else -> input.text.toString()
    }

    private fun updateTypeChips() {
        val chips = listOf(
            typePin to LockType.PIN,
            typePattern to LockType.PATTERN,
            typePassword to LockType.PASSWORD
        )
        val activeColor = getColor(R.color.enroll_text)
        val idleColor = getColor(R.color.enroll_muted)
        for ((view, type) in chips) {
            val active = type == selectedType
            view.setTextColor(if (active) activeColor else idleColor)
            view.setTypeface(null, if (active) Typeface.BOLD else Typeface.NORMAL)
            view.isSelected = active
            view.alpha = if (selectedType == LockType.UNKNOWN) 0.9f else 1f
        }
    }

    private fun updateSaveState() {
        val enabled = selectedType != LockType.UNKNOWN
        saveButton.isEnabled = enabled
        saveButton.alpha = if (enabled) 1f else 0.45f
    }

    private fun updatePatternHint(pattern: String) {
        patternSequence.text = if (pattern.isEmpty()) {
            getString(R.string.enroll_pattern_empty)
        } else {
            getString(R.string.enroll_pattern_count, pattern.length)
        }
    }

    private fun hideKeyboard() {
        try {
            getSystemService(InputMethodManager::class.java)
                ?.hideSoftInputFromWindow(input.windowToken, 0)
        } catch (_: Throwable) {
            // The IME may already be gone.
        }
    }

    private fun save() {
        if (selectedType == LockType.UNKNOWN) return
        val secret = currentSecret()
        val valid = when (selectedType) {
            LockType.PIN -> secret.length in 4..16 && secret.all { it.isDigit() }
            LockType.PATTERN -> DevicePin.isValidPattern(secret)
            LockType.PASSWORD -> DevicePin.isValid(secret)
            LockType.UNKNOWN -> false
        }
        if (!valid) {
            error.text = validationMessage(selectedType)
            error.visibility = View.VISIBLE
            return
        }

        if (confirmationStep == 0) {
            beginConfirmation()
            return
        }

        if (pendingSecret == null || secret != pendingSecret) {
            resetConfirmation()
            applyType(selectedType)
            error.text = getString(R.string.enroll_mismatch)
            error.visibility = View.VISIBLE
            return
        }

        try {
            DevicePin.save(this, secret)
            if (DevicePin.read(this) != secret) {
                resetConfirmation()
                applyType(selectedType)
                error.text = getString(R.string.enroll_failed) + " round-trip check failed"
                error.visibility = View.VISIBLE
                return
            }
            LockTypeStore.set(this, selectedType)
            UnlockEnrollment.markPrompted(this)
            UnlockEnrollment.cancel(this)
            pendingSecret = null
            AgentService.instance?.refreshState()
            Toast.makeText(this, R.string.enroll_saved, Toast.LENGTH_SHORT).show()
            finish()
        } catch (t: Throwable) {
            error.text = getString(R.string.enroll_failed) + " " + describeError(t)
            error.visibility = View.VISIBLE
        }
    }

    private fun validationMessage(type: LockType): String = when (type) {
        LockType.PIN -> getString(R.string.enroll_invalid_pin)
        LockType.PATTERN -> getString(R.string.enroll_invalid_pattern)
        else -> getString(R.string.enroll_invalid_password)
    }

    private fun typeLabel(type: LockType): String = when (type) {
        LockType.PIN -> getString(R.string.enroll_type_pin)
        LockType.PATTERN -> getString(R.string.enroll_type_pattern)
        LockType.PASSWORD -> getString(R.string.enroll_type_password)
        LockType.UNKNOWN -> ""
    }

    private fun sourceLabel(source: String): String = when (source) {
        LockTypeDetector.SOURCE_LOCK_SCREEN ->
            getString(R.string.enroll_detect_source_lock_screen)
        LockTypeDetector.SOURCE_SETTINGS ->
            getString(R.string.enroll_detect_source_settings)
        LockTypeDetector.SOURCE_DEVICE_POLICY ->
            getString(R.string.enroll_detect_source_policy)
        else -> ""
    }

    private fun describeError(t: Throwable): String {
        val parts = mutableListOf<String>()
        var current: Throwable? = t
        var depth = 0
        while (current != null && depth < 4) {
            current.javaClass.simpleName
                .takeIf { it.isNotBlank() && it !in parts }
                ?.let { parts += it }
            current.message
                ?.trim()
                ?.takeIf { it.isNotBlank() && it !in parts }
                ?.let { parts += it }
            current = current.cause
            depth++
        }
        return if (parts.isEmpty()) "unknown error" else parts.joinToString(": ")
    }
}
