package dev.aispace.android.live

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Which network the phone is on: from Wi-Fi to mobile data, or back from none, what waited on the old one's
 * connections never comes. Told on the main thread.
 */
class NetworkWatch(context: Context) {
    private val offline = MutableStateFlow(false)
    val isOffline: StateFlow<Boolean> = offline.asStateFlow()

    /** The phone is on another network than before, or on one again. */
    var onChange: () -> Unit = {}

    private var last: Network? = null

    init {
        val manager = context.getSystemService(ConnectivityManager::class.java)
        if (manager != null) {
            last = manager.activeNetwork
            offline.value = last == null
            try {
                manager.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                    override fun onAvailable(network: Network) {
                        val changed = offline.value || network != last
                        last = network
                        offline.value = false
                        if (changed) onChange()
                    }

                    override fun onLost(network: Network) {
                        if (network != last) return
                        offline.value = true
                    }
                }, Handler(Looper.getMainLooper()))
            } catch (e: RuntimeException) {
                // Too many callbacks on the phone: coming back to the app still looks after the page.
                offline.value = false
            }
        }
    }
}
