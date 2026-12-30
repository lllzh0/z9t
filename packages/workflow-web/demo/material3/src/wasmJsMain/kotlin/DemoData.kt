data class Message(val fromUser: Boolean, val text: String, val steps: List<String> = emptyList())

data class Conversation(val id: Int, val title: String, val updated: String, val messages: List<Message>)

data class ProjectTask(val title: String, val description: String, val done: Boolean)

val SampleConversations = listOf(
    Conversation(
        1, "工作台界面改版", "今天 · 10:42", listOf(
            Message(true, "帮我梳理一下工作台的改版方向。先聚焦对话、任务和历史三个入口。"),
            Message(false, "我整理了两个可先验证的方向：", listOf(
                "把当前对话和输入框放在主区域，让阅读和回复保持在同一视线内。",
                "把项目任务放在右侧，随时查看进度；窄屏用底部导航切换。",
            )),
        ),
    ),
    Conversation(
        2, "会话历史交互梳理", "昨天 · 16:18", listOf(
            Message(true, "回看历史时，我希望能快速定位之前讨论过的决策。"),
            Message(false, "可以先用会话标题定位，再恢复该会话的上下文。"),
        ),
    ),
    Conversation(
        3, "检查窄屏任务卡", "昨天 · 11:05", listOf(
            Message(true, "窄屏下怎样查看项目任务？"),
            Message(false, "可以从底部导航进入任务页。任务详情和完成状态也可以在该页查看。"),
        ),
    ),
)

val SampleTasks = listOf(
    ProjectTask("整理工作台的主要入口", "确认对话、任务、历史和设置的导航位置。", true),
    ProjectTask("对照浅色与深色主题", "确认两套配色中的文字、按钮、选中项和不同层级的表面。", false),
    ProjectTask("走查窄屏交互", "在窄屏验证底部导航、会话输入和任务详情。", false),
)
