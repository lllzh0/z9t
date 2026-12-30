import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

@Composable
fun TasksPage(tasks: List<ProjectTask>, compact: Boolean, onTask: (Int) -> Unit) {
    ScrollingPage(compact) {
        PageTitle("项目任务", "z9t 工作台", compact)
        Column(Modifier.widthIn(max = 760.dp).fillMaxWidth()) { TasksCard(tasks, onTask) }
    }
}

@Composable
fun TasksCard(tasks: List<ProjectTask>, onTask: (Int) -> Unit, onView: (() -> Unit)? = null) {
    val colors = MaterialTheme.colorScheme
    val completed = tasks.count { it.done }
    OutlinedCard(shape = MaterialTheme.shapes.large, colors = CardDefaults.outlinedCardColors(containerColor = colors.surfaceContainerLowest)) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text(if (onView == null) "任务进度" else "项目任务", style = MaterialTheme.typography.titleMedium)
                Text("$completed / ${tasks.size} 已完成", style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant)
            }
            LinearProgressIndicator(
                progress = { completed.toFloat() / tasks.size },
                modifier = Modifier.fillMaxWidth().height(4.dp).semantics { contentDescription = "任务完成进度" },
            )
        }

        tasks.forEachIndexed { index, item ->
            HorizontalDivider(color = colors.outlineVariant.copy(alpha = 0.58f))
            ListItem(
                modifier = Modifier.clickable(role = Role.Button, onClickLabel = "查看任务") { onTask(index) },
                headlineContent = { Text(item.title) },
                supportingContent = { Text(if (item.done) "已完成" else "待处理") },
                leadingContent = {
                    Icon(
                        if (item.done) WorkbenchIcons.CheckCircle else WorkbenchIcons.RadioButtonUnchecked,
                        null, tint = if (item.done) colors.primary else colors.onSurfaceVariant,
                    )
                },
                colors = ListItemDefaults.colors(containerColor = colors.surfaceContainerLowest),
            )
        }

        if (onView != null) {
            TextButton(onClick = onView, modifier = Modifier.align(Alignment.End).padding(end = 8.dp, bottom = 6.dp)) {
                Text("查看全部任务", Modifier.padding(end = 8.dp))
                Icon(WorkbenchIcons.ArrowForward, null, Modifier.size(18.dp))
            }
        }
    }
}

@Composable
fun HistoryPage(conversations: List<Conversation>, compact: Boolean, onOpen: (Int) -> Unit) {
    var query by remember { mutableStateOf("") }
    val results = conversations.filter { it.title.contains(query.trim(), ignoreCase = true) }
    val colors = MaterialTheme.colorScheme
    ScrollingPage(compact) {
        PageTitle("会话历史", "选择会话以继续对话", compact)
        Column(Modifier.widthIn(max = 760.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            OutlinedTextField(
                value = query, onValueChange = { query = it }, singleLine = true,
                modifier = Modifier.fillMaxWidth(), label = { Text("搜索会话标题") },
                leadingIcon = { Icon(WorkbenchIcons.Search, null) }, shape = MaterialTheme.shapes.large,
            )
            OutlinedCard(shape = MaterialTheme.shapes.large, colors = CardDefaults.outlinedCardColors(containerColor = colors.surfaceContainerLowest)) {
                if (results.isEmpty()) {
                    Text("没有找到匹配的会话", Modifier.fillMaxWidth().padding(24.dp), color = colors.onSurfaceVariant)
                }
                results.forEachIndexed { index, conversation ->
                    if (index > 0) HorizontalDivider(color = colors.outlineVariant.copy(alpha = 0.58f))
                    ListItem(
                        modifier = Modifier.clickable(role = Role.Button, onClickLabel = "打开会话") { onOpen(conversation.id) },
                        headlineContent = { Text(conversation.title) },
                        supportingContent = { Text(conversation.updated) },
                        leadingContent = { Icon(WorkbenchIcons.History, null, tint = colors.primary) },
                        trailingContent = { Icon(WorkbenchIcons.ArrowForward, null, Modifier.size(20.dp)) },
                        colors = ListItemDefaults.colors(containerColor = colors.surfaceContainerLowest),
                    )
                }
            }
        }
    }
}

@Composable
fun SettingsPage(
    appearance: Appearance, reducedMotion: Boolean, compact: Boolean,
    onAppearanceChange: (Appearance) -> Unit, onMotionChange: (Boolean) -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    ScrollingPage(compact) {
        PageTitle("设置", "工作台外观与动效", compact)
        Column(Modifier.widthIn(max = 760.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Card(
                colors = CardDefaults.cardColors(containerColor = colors.surfaceContainerLow),
                shape = MaterialTheme.shapes.large,
            ) {
                Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("配色模式", style = MaterialTheme.typography.titleMedium)
                    SingleChoiceSegmentedButtonRow(Modifier.widthIn(max = 440.dp).fillMaxWidth()) {
                        Appearance.entries.forEachIndexed { index, mode ->
                            SegmentedButton(
                                shape = SegmentedButtonDefaults.itemShape(index, Appearance.entries.size),
                                onClick = { onAppearanceChange(mode) }, selected = appearance == mode,
                            ) { Text(mode.label) }
                        }
                    }
                }
            }
            Surface(shape = MaterialTheme.shapes.large, color = colors.surfaceContainerLow) {
                ListItem(
                    headlineContent = { Text("减少动效") },
                    supportingContent = { Text("切换页面时立即显示内容") },
                    trailingContent = {
                        Switch(
                            checked = reducedMotion, onCheckedChange = onMotionChange,
                            modifier = Modifier.semantics { contentDescription = "减少动效" },
                        )
                    },
                    colors = ListItemDefaults.colors(containerColor = colors.surfaceContainerLow),
                )
            }
        }
    }
}
