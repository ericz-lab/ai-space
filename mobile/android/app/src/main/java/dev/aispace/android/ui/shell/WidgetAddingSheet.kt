package dev.aispace.android.ui.shell

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.aispace.android.R
import dev.aispace.android.WidgetAdding
import dev.aispace.android.ui.theme.AiTheme

/** After a tap on "add to the home screen" in the Space's page, where the system's own dialog cannot come. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun WidgetAddingSheet(adding: WidgetAdding, close: () -> Unit) {
    val t = AiTheme.tokens
    ModalBottomSheet(onDismissRequest = close, containerColor = t.ground) {
        Column(Modifier.fillMaxWidth().padding(start = 24.dp, end = 24.dp, bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            val title = if (adding is WidgetAdding.ByHand) stringResource(R.string.home_widget_add_title, adding.title) else stringResource(R.string.home_widget_add_failed)
            Text(title, fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = t.text)
            val lines = when (adding) {
                is WidgetAdding.ByHand -> listOf(
                    stringResource(R.string.home_widget_add_intro), stringResource(R.string.home_widget_add_step_1),
                    stringResource(R.string.home_widget_add_step_2), stringResource(R.string.home_widget_add_step_3, adding.title),
                )
                is WidgetAdding.Gone -> listOf(stringResource(R.string.home_widget_add_gone))
                is WidgetAdding.NoAnswer -> listOf(stringResource(R.string.home_widget_away))
            }
            for (line in lines) Text(line, fontSize = 15.sp, lineHeight = 22.sp, color = t.text)
        }
    }
}
