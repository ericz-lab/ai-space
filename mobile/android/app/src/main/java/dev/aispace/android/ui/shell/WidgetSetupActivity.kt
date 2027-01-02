package dev.aispace.android.ui.shell

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import dev.aispace.android.AISpaceApplication
import dev.aispace.android.AppModel
import dev.aispace.android.MainActivity
import dev.aispace.android.R
import dev.aispace.android.core.CatalogWidget
import dev.aispace.android.core.Connection
import dev.aispace.android.core.WidgetPlacement
import dev.aispace.android.live.PhoneWidgets
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.widget.SpaceWidget
import dev.aispace.android.widget.WidgetJob
import java.util.UUID

/**
 * Which widget of which Space a widget of the home screen shows: opened by the launcher when one is added, and again
 * to change it. Closed without a choice, the launcher takes the new one away.
 */
class WidgetSetupActivity : ComponentActivity() {
    private val model: AppModel get() = (application as AISpaceApplication).model

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val id = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
        val result = Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id)
        setResult(Activity.RESULT_CANCELED, result)
        if (!SpaceWidget.isOurs(this, id)) return finish()
        enableEdgeToEdge()
        setContent {
            AppTheme(model) {
                WidgetSetupScreen(
                    model, model.phoneWidgets.placements[id],
                    choose = { space, widget ->
                        model.phoneWidgets.place(id, space.id, widget.id)
                        WidgetJob.read(this)
                        setResult(Activity.RESULT_OK, result)
                        finish()
                    },
                    openApp = {
                        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                        finish()
                    },
                )
            }
        }
    }
}

@Composable
private fun WidgetSetupScreen(model: AppModel, now: WidgetPlacement?, choose: (Connection, CatalogWidget) -> Unit, openApp: () -> Unit) {
    val t = AiTheme.tokens
    val view = LocalView.current
    SideEffect {
        val window = (view.context as? Activity)?.window ?: return@SideEffect
        WindowCompat.getInsetsController(window, view).apply {
            isAppearanceLightStatusBars = !t.dark
            isAppearanceLightNavigationBars = !t.dark
        }
    }
    val spaces by model.store.connections.collectAsState()
    val listed = remember { mutableStateMapOf<UUID, PhoneWidgets.Listed>() }
    var attempt by rememberSaveable { mutableIntStateOf(0) }
    for (space in spaces) {
        LaunchedEffect(space.id, attempt) {
            if (listed[space.id] is PhoneWidgets.Listed.Widgets) return@LaunchedEffect
            listed.remove(space.id)
            listed[space.id] = model.phoneWidgets.list(space)
        }
    }
    LazyColumn(
        Modifier.fillMaxSize().background(t.ground).statusBarsPadding().navigationBarsPadding(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item("title") {
            Text(
                stringResource(R.string.home_widget_setup_title), fontSize = 22.sp, fontWeight = FontWeight.SemiBold, color = t.text,
                modifier = Modifier.padding(start = 4.dp, top = 8.dp, bottom = 8.dp),
            )
        }
        if (spaces.isEmpty()) item("none") { Said(stringResource(R.string.home_widget_setup_no_space), stringResource(R.string.home_widget_setup_open), openApp) }
        for (space in spaces) {
            // One Space needs no name over its widgets.
            if (spaces.size > 1) item("space-${space.id}") {
                Text(space.name, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = t.secondaryText, modifier = Modifier.padding(start = 4.dp, top = 12.dp))
            }
            item("list-${space.id}") {
                when (val l = listed[space.id]) {
                    null -> Row(Modifier.padding(4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = t.accent)
                        Text(stringResource(R.string.home_widget_loading), color = t.secondaryText)
                    }
                    is PhoneWidgets.Listed.Away -> Said(stringResource(R.string.home_widget_away), stringResource(R.string.shell_retry)) { attempt++ }
                    is PhoneWidgets.Listed.SignIn -> Said(stringResource(R.string.home_widget_setup_sign_in), stringResource(R.string.home_widget_setup_open), openApp)
                    is PhoneWidgets.Listed.Unpaired -> Said(stringResource(R.string.home_widget_unpaired), stringResource(R.string.home_widget_setup_open), openApp)
                    is PhoneWidgets.Listed.Widgets ->
                        if (l.widgets.isEmpty()) Said(stringResource(R.string.home_widget_setup_none))
                        else Widgets(l.widgets, chosen = now?.widget?.takeIf { now.space == space.id }) { choose(space, it) }
                }
            }
        }
    }
}

@Composable
private fun Widgets(widgets: List<CatalogWidget>, chosen: String?, choose: (CatalogWidget) -> Unit) {
    val t = AiTheme.tokens
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(t.solid).border(1.dp, t.hairline, RoundedCornerShape(16.dp))) {
        for (w in widgets) {
            Row(
                Modifier.fillMaxWidth().clickable { choose(w) }.heightIn(min = 56.dp).padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text(w.displayTitle(), fontSize = 16.sp, color = t.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    // Two machines may have a widget of the same name.
                    w.peer?.let { Text(it, fontSize = 13.sp, color = t.secondaryText) }
                }
                if (w.id == chosen) Icon(Icons.Filled.CheckCircle, contentDescription = stringResource(R.string.home_widget_setup_chosen), tint = t.accent)
            }
        }
    }
}

@Composable
private fun Said(text: String, button: String? = null, act: () -> Unit = {}) {
    val t = AiTheme.tokens
    Column(Modifier.padding(horizontal = 4.dp)) {
        Text(text, fontSize = 15.sp, lineHeight = 22.sp, color = t.secondaryText)
        if (button != null) TextButton(onClick = act, contentPadding = PaddingValues(0.dp)) { Text(button, color = t.accent) }
    }
}
