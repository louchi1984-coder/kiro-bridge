# Kiro Bridge Windows

原生 Windows 管理窗口与本机 Anthropic Messages 网关。桥接继续调用官方 Kiro CLI 的 ACP v2，Claude 接入继续使用固定版本的 CC Switch 兼容代码。

解压后运行 `Kiro Bridge.exe`。包内有 Node 和兼容模块。Bridge 会在 PATH 和本机安装目录查找官方 Kiro CLI。缺少时点击「安装 Kiro」，已有版本可点击「更新 Kiro」。手动下载的版本保存在 Bridge 数据目录的 kiro-cli 子目录，优先使用。无需安装 Node、Rust 或 WSL。新数据默认保存在固定用户目录 `%USERPROFILE%\AppData\Local\KiroBridge\data`，更换应用目录后继续使用同一份账号、额度缓存和会话。旧版 `work/data` 不会自动复制或删除，迁移前请看下节。

历史候选版曾在一台 Windows 10 x64 机器上通过 CLI 2.34.2、ACP v2、Google JSON 导入及身份校验、额度、工具往返和重启续接验收，并在当时的商店版 Claude Desktop 收到测试回复；官方交互式登录未验收。这些历史结果不代表当前源码或其他 Windows 机器已通过验收。Kiro CLI 的系统要求请以官方文档为准。

## 第一次使用

打开 `Kiro Bridge.exe`，点「＋ 添加账号」登录 Kiro。

- **账号密码**　选「官方登录」，按弹出的 PowerShell 窗口提示，在浏览器的官方页面输入账号和密码并完成授权。
- **账号 JSON**　选「导入 JSON…」，粘贴内容或点「选择文件…」，点「导入」后再点「切换」。

确认目标账号旁显示「当前」，点右上角「连接桥接」。等按钮变成「接入 Claude」，保存正在进行的任务，再点击并确认。若 Claude Desktop 没有自动打开，点「打开 Claude」，然后选择 Kiro 提供的 Claude 模型。

## 如何找到 Claude Desktop

**启动应用**　Bridge 通过 Windows 注册的 `claude://` 链接请求打开 Claude Desktop，无需选择 `Claude.exe`。按 `Win + R`，输入 `claude://` 并回车可以单独测试。若 Windows 提示选择应用，请先检查 Claude Desktop 是否已安装、是否已关联该协议。也可以从开始菜单手动打开已安装的 Claude Desktop。

**查找配置**　Bridge 按下列顺序选取第一个已存在的目录，读写其中的 `claude_desktop_config.json`。都不存在时使用第一项。

1. `%LOCALAPPDATA%\Claude`
2. `%APPDATA%\Claude`
3. `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude`
4. `%LOCALAPPDATA%\Packages\AnthropicPBC.Claude_fnn82j28hfe8t\LocalCache\Roaming\Claude`

第三方网关配置单独保存在 `%LOCALAPPDATA%\Claude-3p`。管理窗口的「已接入 Claude」表示桥接服务就绪且已选中对应配置。能否自动打开应用还取决于系统的协议关联。

## 操作

- 打开时先读取本地账号和额度缓存，不会逐账号登录检测或查询额度。已有数据的 `accounts`、`runtime`、`status` 刷新不再反复重设 DACL；首次创建数据和明确写入操作仍检查或设置私有文件权限。界面在前台每 20 秒轻量刷新，有未完成登录时同时重读本地账号，不自动查额度。
- 添加账号可使用官方登录，或粘贴、选择 JSON 文件。共享源码支持 BuilderId / Google / GitHub 解析与刷新，导入存入独立目录；GitHub 尚未在 Windows 实机验收或更新既有安装包。导入结果位于账号列表顶部，可选择复制和滚动查看全部明细；批量部分失败和整体失败均标红，不能只看成功数量。
- 手动切号后，已有聊天和新聊天的下一次请求均使用所选账号。切到不同账号时按 Claude 历史恢复上下文，不再锁定旧账号；账号未变时仍可原生续接。
- 额度按钮手动调用 GetUsageLimits；导入和切换成功后各查询一次，顶部批量刷新跳过需重新登录的账号。查询直接读取该账号已保存的凭据，必要时刷新过期令牌，不再额外先跑一次 `whoami`；导入和官方登录时的身份核对仍保留。查询失败保留上次成功额度，并显示原因。
- 启动桥接后点击“接入 Claude”，确认结束现有任务后，应用先向 Claude Desktop 和 CC Switch 请求正常退出，确认进程已结束才备份并写接入配置，然后重开 Claude。若应用未退出，会提示手动退出，不会强制杀进程或继续覆盖配置。接入使用官方 Desktop 模型格式及统一代理设置。
- 默认读取 Windows 当前用户系统 HTTP/HTTPS 代理，显式 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY 优先；本地 127.0.0.1 直连。没有显式系统代理时走系统直连/TUN。仅 PAC/SOCKS 的设置会给出说明，不会擅自切节点。
- Claude 模型是否可用取决于 Kiro 对当前网络返回的列表。现场关闭代理时没有 Claude，通过已授权的临时代理后恢复；测试代理已撤销，日常使用请配置 Windows 自己的网络。
- 现场旧版 Desktop 不识别新版 egressProxyUrl，下载其 Claude Code 组件时仍需 Windows 系统代理/TUN。桌面验收使用了仅限测试进程的临时代理参数；没有把 Mac 地址或该参数写入发行版，也没有改 Windows 全局代理。
- 关闭管理窗口只退出界面，后台继续运行；“停止服务并退出”才关闭桥接。后台只在用户明确启动后运行，由一个独立守护进程管理工作进程：工作进程意外退出后等 15 秒重新拉起；主动停止会取消待重启任务，不会重新拉起。没有安装 Windows 系统服务、开机任务或登录自启项。原生 CLI 在启动中尚未返回时，正常停止可能需等待启动收尾，界面会提示服务正在关闭。
- 更新 Kiro 是手动操作：官方 manifest、SHA-256 和 Authenticode 校验，独立目录提取并检查 ACP v2。新版本失败保留当前版本。

当前版本使用私有凭据文件：Windows DACL 仅允许当前用户访问。不会访问或覆盖 Mac 的账号库，也不会把 Mac 凭据放进分发包。

## 旧版数据迁移

固定目录尚未创建且当前应用目录含旧版 `work/data/config.json` 时，先沿用这份旧数据，避免打开原有应用后突然看不到账号。此兼容读取不会自动迁移凭据；不同旧应用目录也不会自动合并。

已有旧数据时，应先取得用户对停止服务和复制账号数据的明确批准，再迁移，之后启动新版。不要先打开一个不含旧数据的新副本：它会创建固定空数据目录，迁移工具随后会为避免覆盖而拒绝继续。

确认桥接及其守护进程均已停止后，在新版完整目录中运行：

```powershell
.\runtime\node.exe .\src\windows\migrate-data.mjs --approved '旧版应用完整目录'
```

迁移保留原数据并创建校验过的私有备份，复制账号、凭据、额度缓存和会话，更新账号目录引用；不复制旧控制令牌、锁或临时进程目录。目标已存在、服务仍在运行或有未完成账号操作时会拒绝覆盖。迁移成功后再打开新版，不需要重新导入原账号。`KB_DATA_DIR` 仍可显式指定独立验收或回退目录。

## 从源码构建

需要 Windows、Node 22.16+、Rust/Cargo 和系统自带 .NET Framework C# 编译器。构建使用已有工具；不通过脚本安装 SDK。

1. 首次构建在明确允许下载依赖后运行 `cargo fetch --locked --manifest-path src/cc-switch/Cargo.toml`；之后默认离线构建。
2. 在 PowerShell 中执行 `node src/windows/build.mjs`。默认构建不要求预装 CLI。
3. 结果在 `work/windows-build/Kiro-Bridge-Windows-*`。构建不会复制项目已有的 `work/data`、账号、密钥或会话。

外部 CLI 依赖版已在 Windows 10 x64 上完成独立构建，验证了缺少 CLI 时的提示，以及本机官方 CLI 的签名、版本和 ACP v2 检查。Windows 专项、CLI 依赖、API 和账号测试共 132 项通过，3 项 macOS 专用测试跳过。完整的图形界面操作、交互式登录和实际对话仍需进一步验收。
