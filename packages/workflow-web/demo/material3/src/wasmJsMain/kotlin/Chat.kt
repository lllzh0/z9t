import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
fun ChatPage(
    conversation: Conversation,
    draft: String,
    tasks: List<ProjectTask>,
    compact: Boolean,
    onDraft: (String) -> Unit,
    onSend: () -> Unit,
    onNew: () -> Unit,
    onTasks: () -> Unit,
    onTask: (Int) -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    WorkbenchPage(compact) { padding ->
        BoxWithConstraints(Modifier.fillMaxSize().padding(padding)) {
            val showContext = maxWidth >= 920.dp
            Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(if (compact) 16.dp else 24.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.weight(1f)) {
                        PageTitle(conversation.title, "z9t · ${conversation.updated}", compact)
                    }
                    if (compact) {
                        FilledTonalIconButton(onClick = onNew) { Icon(WorkbenchIcons.Add, "新会话") }
                    }
                }

                Row(Modifier.weight(1f).fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(24.dp)) {
                    Surface(
                        modifier = Modifier.weight(1f).fillMaxSize(),
                        color = colors.surfaceContainerLowest, shape = MaterialTheme.shapes.extraLarge,
                        border = CardDefaults.outlinedCardBorder(),
                    ) {
                        Column(Modifier.fillMaxSize()) {
                            Row(
                                Modifier.fillMaxWidth().padding(horizontal = if (compact) 16.dp else 24.dp, vertical = 14.dp),
                                horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(WorkbenchIcons.AutoAwesome, null, Modifier.size(20.dp), tint = colors.primary)
                                Text("Agent 对话", style = MaterialTheme.typography.titleMedium)
                            }
                            HorizontalDivider(color = colors.outlineVariant.copy(alpha = 0.58f))
                            Box(Modifier.weight(1f).fillMaxWidth()) {
                                if (conversation.messages.isEmpty()) {
                                    Column(
                                        Modifier.align(Alignment.Center).padding(24.dp),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        Icon(WorkbenchIcons.AutoAwesome, null, Modifier.size(32.dp), tint = colors.primary)
                                        Text("开始一段对话", style = MaterialTheme.typography.headlineSmall)
                                        Text("在下方输入一条消息。", color = colors.onSurfaceVariant)
                                    }
                                } else {
                                    key(conversation.id) { ConversationTimeline(conversation.messages, compact) }
                                }
                            }
                            Composer(draft, compact, onDraft, onSend)
                        }
                    }

                    if (showContext) {
                        Column(
                            Modifier.width(312.dp).verticalScroll(rememberScrollState()),
                            verticalArrangement = Arrangement.spacedBy(16.dp),
                        ) {
                            Card(
                                shape = MaterialTheme.shapes.large,
                                colors = CardDefaults.cardColors(
                                    containerColor = colors.primaryContainer, contentColor = colors.onPrimaryContainer,
                                ),
                            ) {
                                Column(
                                    Modifier.fillMaxWidth().padding(20.dp),
                                    verticalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    Surface(shape = MaterialTheme.shapes.medium, color = colors.primary) {
                                        Box(Modifier.size(40.dp), contentAlignment = Alignment.Center) {
                                            Icon(WorkbenchIcons.FolderOpen, null, Modifier.size(22.dp))
                                        }
                                    }
                                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                        Text("当前项目", style = MaterialTheme.typography.labelMedium)
                                        Text("z9t 工作台", style = MaterialTheme.typography.headlineSmall)
                                    }
                                }
                            }
                            TasksCard(tasks, onTask, onTasks)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ConversationTimeline(messages: List<Message>, compact: Boolean) {
    val scroll = rememberLazyListState()
    LaunchedEffect(messages.size) {
        if (messages.size > 2) scroll.scrollToItem(messages.lastIndex)
    }
    LazyColumn(
        Modifier.fillMaxSize(), state = scroll, verticalArrangement = Arrangement.spacedBy(20.dp),
        contentPadding = PaddingValues(horizontal = if (compact) 14.dp else 28.dp, vertical = 20.dp),
    ) {
        items(messages) { message -> MessageBubble(message) }
    }
}

@Composable
private fun MessageBubble(message: Message) {
    val colors = MaterialTheme.colorScheme
    Column(
        Modifier.fillMaxWidth(),
        horizontalAlignment = if (message.fromUser) Alignment.End else Alignment.Start,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            if (!message.fromUser) {
                Surface(color = colors.secondaryContainer, shape = MaterialTheme.shapes.small) {
                    Box(Modifier.size(26.dp), contentAlignment = Alignment.Center) {
                        Icon(WorkbenchIcons.AutoAwesome, null, Modifier.size(15.dp))
                    }
                }
            }
            Text(if (message.fromUser) "你" else "z9t Agent", style = MaterialTheme.typography.labelLarge, color = colors.onSurfaceVariant)
        }
        Surface(
            modifier = Modifier.widthIn(max = 580.dp),
            color = if (message.fromUser) colors.secondaryContainer else colors.surfaceContainerLow,
            contentColor = if (message.fromUser) colors.onSecondaryContainer else colors.onSurface,
            shape = MaterialTheme.shapes.large,
        ) {
            Column(Modifier.padding(horizontal = 16.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(message.text, style = MaterialTheme.typography.bodyLarge)
                message.steps.forEach { step ->
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Icon(WorkbenchIcons.CheckCircle, null, Modifier.size(18.dp), tint = colors.primary)
                        Text(step, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        }
    }
}

@Composable
private fun Composer(draft: String, compact: Boolean, onDraft: (String) -> Unit, onSend: () -> Unit) {
    val padding = if (compact) 14.dp else 24.dp
    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.58f))
    Row(
        Modifier.fillMaxWidth().padding(start = padding, end = padding, top = 12.dp, bottom = 18.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        OutlinedTextField(
            value = draft, onValueChange = onDraft, modifier = Modifier.weight(1f),
            label = { Text("输入消息", maxLines = 1, overflow = TextOverflow.Ellipsis) },
            maxLines = 3, shape = MaterialTheme.shapes.large,
        )
        Button(onClick = onSend, enabled = draft.isNotBlank()) {
            Icon(WorkbenchIcons.Send, null, Modifier.size(18.dp))
            Spacer(Modifier.width(8.dp))
            Text("发送")
        }
    }
}
