package dev.aispace.android.web

import android.graphics.Color
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

/** A video or an element of a page that asked for the whole screen: over everything, without the bars. Back leaves it. */
internal class FullScreen(private val activity: ComponentActivity, view: View, private val left: () -> Unit) {
    private val cover = FrameLayout(activity).apply {
        setBackgroundColor(Color.BLACK)
        isClickable = true
        addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    }
    private val bars = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
    private val back = object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() = leave()
    }
    private var isOver = false

    init {
        (activity.window.decorView as ViewGroup).addView(cover, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        bars.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        bars.hide(WindowInsetsCompat.Type.systemBars())
        // The last one added is asked first, before the pages' own.
        activity.onBackPressedDispatcher.addCallback(back)
    }

    fun leave() {
        if (isOver) return
        isOver = true
        back.remove()
        cover.removeAllViews()
        (cover.parent as? ViewGroup)?.removeView(cover)
        bars.show(WindowInsetsCompat.Type.systemBars())
        left()
    }
}
