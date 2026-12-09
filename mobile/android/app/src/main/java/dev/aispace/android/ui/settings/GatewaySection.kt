package dev.aispace.android.ui.settings

import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Hub
import androidx.compose.ui.res.stringResource
import dev.aispace.android.AppModel
import dev.aispace.android.HubPage
import dev.aispace.android.R

/** Gateway: the built-in model gateway and magpie, after Models as the panel's settings have it (src/web/SettingsNav.tsx). */
internal fun LazyListScope.gateway(model: AppModel) {
    section(
        "gateway",
        header = { stringResource(R.string.gw_section) },
        rows = listOf(pageRow("gateway", R.string.gw_title, Icons.Outlined.Hub, HubPage.Gateway, model)),
    )
}
