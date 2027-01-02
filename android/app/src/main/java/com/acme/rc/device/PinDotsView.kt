package com.acme.rc.device

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.util.AttributeSet
import android.view.View

/** Lock-screen style PIN dots. Shows four faint empty dots before entry. */
class PinDotsView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyleAttr: Int = 0
) : View(context, attrs, defStyleAttr) {

    private var count = 0

    private val filledPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = 0xFFF3F5F9.toInt()
        style = Paint.Style.FILL
    }
    private val emptyPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = 0xFF8B94A7.toInt()
        style = Paint.Style.STROKE
        strokeWidth = dp(1.5f)
    }

    fun setCount(value: Int) {
        val clamped = value.coerceIn(0, 16)
        if (clamped == count) return
        count = clamped
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val shownEmpty = count == 0
        val dots = if (shownEmpty) 4 else count
        if (dots <= 0) return

        val radius = dp(5.5f)
        val maxGap = dp(16f)
        val available = width.coerceAtLeast(1) - paddingLeft - paddingRight
        val needed = dots * radius * 2f
        val gap = if (dots > 1) {
            minOf(maxGap, ((available - needed) / (dots - 1)).coerceAtLeast(dp(6f)))
        } else {
            0f
        }
        val total = dots * radius * 2f + gap * (dots - 1)
        var x = (width - total) / 2f + radius
        val cy = height / 2f
        for (i in 0 until dots) {
            if (shownEmpty) {
                canvas.drawCircle(x, cy, radius, emptyPaint)
            } else {
                canvas.drawCircle(x, cy, radius, filledPaint)
            }
            x += radius * 2f + gap
        }
    }

    private fun dp(value: Float): Float = value * resources.displayMetrics.density
}
