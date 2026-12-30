@file:OptIn(ExperimentalMaterial3Api::class, kotlin.js.ExperimentalWasmJsInterop::class)

import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.tween
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.ComposeViewport
import kotlinx.browser.document
import kotlinx.coroutines.launch

private enum class Destination(val label: String, val icon: ImageVector) {
    Chat("对话", WorkbenchIcons.Forum),
    Tasks("任务", WorkbenchIcons.TaskAlt),
    History("历史", WorkbenchIcons.History),
    Settings("设置", WorkbenchIcons.Settings),
}

enum class Appearance(val label: String) { System("跟随系统"), Light("浅色"), Dark("深色") }

@JsFun("() => window.matchMedia('(prefers-reduced-motion: reduce)').matches")
private external fun prefersReducedMotion(): Boolean

@JsFun("() => { try { return localStorage.getItem('z9t-md3-appearance') || ''; } catch { return ''; } }")
private external fun savedAppearance(): String

@JsFun("(mode) => { try { localStorage.setItem('z9t-md3-appearance', mode); } catch {} }")
private external fun storeAppearance(mode: String)

@OptIn(ExperimentalComposeUiApi::class)
fun main() {
    document.getElementById("loading")?.remove()
    ComposeViewport(document.getElementById("app")!!) { Workbench() }
}

@Composable
private fun Workbench() {
    var destination by remember { mutableStateOf(Destination.Chat) }
    var appearance by remember {
        val saved = savedAppearance()
        mutableStateOf(Appearance.entries.find { it.name == saved } ?: Appearance.System)
    }
    val systemDark = isSystemInDarkTheme()
    val dark = when (appearance) {
        Appearance.System -> systemDark
        Appearance.Light -> false
        Appearance.Dark -> true
    }
    var reducedMotion by remember { mutableStateOf(prefersReducedMotion()) }
    var conversations by remember { mutableStateOf(SampleConversations) }
    var activeId by remember { mutableStateOf(SampleConversations.first().id) }
    var drafts by remember { mutableStateOf(emptyMap<Int, String>()) }
    var tasks by remember { mutableStateOf(SampleTasks) }
    var taskDetail by remember { mutableStateOf<Int?>(null) }
    val conversation = conversations.first { it.id == activeId }
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()

    fun selectAppearance(next: Appearance) {
        appearance = next
        storeAppearance(next.name)
    }

    fun newConversation() {
        activeId = conversations.maxOf { it.id } + 1
        conversations = listOf(Conversation(activeId, "新会话", "刚刚", emptyList())) + conversations
        destination = Destination.Chat
        scope.launch { snackbar.showSnackbar("已创建新会话") }
    }

    fun send() {
        val prompt = drafts[activeId]?.trim().orEmpty()
        if (prompt.isEmpty()) return
        val updated = conversation.copy(
            title = if (conversation.messages.isEmpty()) prompt.lineSequence().first().take(24) else conversation.title,
            updated = "刚刚",
            messages = conversation.messages + listOf(
                Message(true, prompt),
                Message(false, "这是一条演示回复。你可以继续操作，也可以在「历史」中回看这个会话。"),
            ),
        )
        conversations = listOf(updated) + conversations.filter { it.id != activeId }
        drafts = drafts - activeId
    }

    WorkbenchTheme(dark) {
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val compact = maxWidth < 600.dp
            Scaffold(
                containerColor = MaterialTheme.colorScheme.background,
                topBar = {
                    WorkbenchAppBar(compact, dark) {
                        selectAppearance(if (dark) Appearance.Light else Appearance.Dark)
                    }
                },
                bottomBar = {
                    if (compact) {
                        NavigationBar(containerColor = MaterialTheme.colorScheme.surfaceContainer) {
                            Destination.entries.forEach { page ->
                                NavigationBarItem(
                                    selected = destination == page, onClick = { destination = page },
                                    icon = { Icon(page.icon, contentDescription = null) }, label = { Text(page.label) },
                                )
                            }
                        }
                    }
                },
                snackbarHost = { SnackbarHost(snackbar) },
            ) { padding ->
                Row(Modifier.fillMaxSize().padding(padding)) {
                    if (!compact) {
                        WorkbenchRail(destination, { destination = it }, ::newConversation)
                    }
                    Crossfade(
                        targetState = destination,
                        modifier = Modifier.weight(1f).fillMaxHeight(),
                        animationSpec = tween(if (reducedMotion) 0 else 180),
                        label = "工作台导航",
                    ) { page ->
                        when (page) {
                            Destination.Chat -> ChatPage(
                                conversation, drafts[activeId].orEmpty(), tasks, compact,
                                onDraft = { drafts = drafts + (activeId to it) },
                                onSend = ::send, onNew = ::newConversation,
                                onTasks = { destination = Destination.Tasks }, onTask = { taskDetail = it },
                            )
                            Destination.Tasks -> TasksPage(tasks, compact) { taskDetail = it }
                            Destination.History -> HistoryPage(conversations, compact) {
                                activeId = it
                                destination = Destination.Chat
                            }
                            Destination.Settings -> SettingsPage(
                                appearance, reducedMotion, compact, ::selectAppearance,
                                onMotionChange = { reducedMotion = it },
                            )
                        }
                    }
                }
            }
        }

        taskDetail?.let { index ->
            val task = tasks[index]
            AlertDialog(
                onDismissRequest = { taskDetail = null },
                icon = { Icon(WorkbenchIcons.TaskAlt, contentDescription = null) },
                title = { Text(task.title) },
                text = { Text(task.description) },
                dismissButton = { TextButton(onClick = { taskDetail = null }) { Text("关闭") } },
                confirmButton = {
                    TextButton(onClick = {
                        tasks = tasks.mapIndexed { position, item ->
                            if (index == position) item.copy(done = !item.done) else item
                        }
                        taskDetail = null
                        scope.launch { snackbar.showSnackbar(if (task.done) "任务已重新打开" else "任务已完成") }
                    }) { Text(if (task.done) "重新打开" else "标记完成") }
                },
            )
        }
    }
}

@Composable
private fun WorkbenchAppBar(compact: Boolean, dark: Boolean, onTheme: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Column {
        TopAppBar(
            title = {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Surface(color = colors.primary, shape = MaterialTheme.shapes.medium) {
                        Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) {
                            Icon(WorkbenchIcons.Terminal, null, Modifier.size(22.dp))
                        }
                    }
                    Text("z9t", style = MaterialTheme.typography.titleLarge)
                    if (!compact) {
                        Text("本地工作台", style = MaterialTheme.typography.labelLarge, color = colors.onSurfaceVariant)
                    }
                }
            },
            actions = {
                Surface(color = colors.secondaryContainer, shape = MaterialTheme.shapes.extraLarge) {
                    Row(
                        Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(WorkbenchIcons.CheckCircle, null, Modifier.size(16.dp))
                        Text("离线演示", style = MaterialTheme.typography.labelMedium)
                    }
                }
                Spacer(Modifier.size(12.dp))
                FilledTonalIconButton(onClick = onTheme) {
                    Icon(
                        if (dark) WorkbenchIcons.LightMode else WorkbenchIcons.DarkMode,
                        if (dark) "切换到浅色模式" else "切换到深色模式",
                    )
                }
                Spacer(Modifier.size(12.dp))
            },
            colors = TopAppBarDefaults.topAppBarColors(containerColor = colors.surface),
        )
        HorizontalDivider(color = colors.outlineVariant.copy(alpha = 0.58f))
    }
}

@Composable
private fun WorkbenchRail(destination: Destination, onNavigate: (Destination) -> Unit, onNew: () -> Unit) {
    NavigationRail(
        modifier = Modifier.fillMaxHeight(),
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        header = {
            Spacer(Modifier.size(12.dp))
            FloatingActionButton(onClick = onNew) { Icon(WorkbenchIcons.Add, "新会话") }
            Spacer(Modifier.size(24.dp))
        },
    ) {
        Destination.entries.forEach { page ->
            NavigationRailItem(
                selected = destination == page, onClick = { onNavigate(page) },
                icon = { Icon(page.icon, null) }, label = { Text(page.label) },
            )
        }
    }
}

@Composable
fun WorkbenchPage(compact: Boolean, content: @Composable (PaddingValues) -> Unit) {
    val margin = if (compact) 16.dp else 32.dp
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Box(Modifier.widthIn(max = 1440.dp).fillMaxSize()) {
            content(PaddingValues(horizontal = margin, vertical = if (compact) 20.dp else 32.dp))
        }
    }
}

@Composable
fun PageTitle(title: String, description: String, compact: Boolean) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            title, Modifier.semantics { heading() },
            style = if (compact) MaterialTheme.typography.headlineSmall else MaterialTheme.typography.headlineLarge,
        )
        Text(description, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
fun ScrollingPage(compact: Boolean, content: @Composable () -> Unit) {
    WorkbenchPage(compact) { padding ->
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(padding),
            verticalArrangement = Arrangement.spacedBy(24.dp),
        ) { content() }
    }
}
