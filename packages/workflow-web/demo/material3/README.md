# z9t Material Design 3 工作台演示

用 Compose Multiplatform 的 Material 3 组件展示 z9t 的对话、任务、历史和设置。对话回复、项目和任务使用本地示例数据。主题选择会保存在浏览器中，示例数据在刷新后重置。

需要 JDK 17 或 21、Gradle 8.14.3，以及支持 WebAssembly GC 的现代浏览器。从本目录运行以下命令。

```sh
gradle wasmJsBrowserDevelopmentRun
```

也可执行 `gradle wasmJsBrowserDistribution` 构建静态文件，再通过 HTTP 提供 `build/dist/wasmJs/productionExecutable` 目录。

右上角可快速切换浅色和深色。设置也提供跟随系统及减少动效选项。宽屏显示导航轨道和项目任务侧栏，窄屏使用底部导航。可以新建会话、发送样例消息、搜索历史标题，以及标记或重新打开任务。

中文字体为 Noto Sans SC 子集，覆盖常用简体字和标点。字体以 [SIL Open Font License](src/wasmJsMain/resources/Noto-Sans-SC-OFL.txt) 分发。

图标使用 Google Material Symbols Outlined，以 [Apache License 2.0](src/wasmJsMain/resources/Material-Symbols-LICENSE.txt) 分发。
