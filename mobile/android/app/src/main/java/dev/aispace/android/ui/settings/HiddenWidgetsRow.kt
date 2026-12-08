package dev.aispace.android.ui.settings

import androidx.compose.foundation.layout.RowScope
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import dev.aispace.android.R
import dev.aispace.android.ui.home.HomeType
import dev.aispace.android.ui.theme.AiTheme

/** General's row for the widgets removed from the panel (src/web/App.tsx `settings.hiddenWidgets`). */
@Composable
internal fun RowScope.HiddenWidgetsRow(count: Int) {
    val t = AiTheme.tokens
    Text(stringResource(R.string.settings_hidden_widgets, count), style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
    Text(stringResource(R.string.settings_show_again), style = HomeType.body, color = t.accent)
}
