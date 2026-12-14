<p align="center">
  <img src="assets/kiro-bridge-v1.png" width="92" alt="Kiro Bridge">
</p>
<h1 align="center">Kiro Bridge</h1>
<p align="center">
  <strong>在 Claude Desktop 里，用上 Kiro 的 Claude 模型。</strong><br>
  Use Claude models from Kiro in Claude Desktop on macOS and Windows.
</p>
<p align="center">
  <a href="#接入-claude-desktop">怎么用</a> ·
  <a href="#macos">macOS 构建</a> ·
  <a href="#windows">Windows 构建</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="LICENSE">AGPL-3.0</a>
</p>

把你的 Kiro 账号接入 **Claude Desktop**，选好模型就能开始对话。你可以在熟悉的桌面窗口里使用工具、接着上次的对话继续聊。

打开 Kiro Bridge，查看各账号的剩余额度和正在运行的任务数，或切换下一次请求使用的账号。

<p align="center">
  <img src="docs/kiro-bridge-macos.png" width="700" alt="Kiro Bridge 的 macOS 窗口，展示 Claude 连接状态、进行中的任务和四个示例账号的剩余额度"><br>
  <sub>macOS 管理窗口 · 使用虚构账号与示例额度</sub>
</p>

## 接入 Claude Desktop

### 第一步　登录 Kiro

打开 Kiro Bridge，点击 **「＋ 添加账号」**，任选一种方式登录。若右下角提示「安装 Kiro」，请先点它安装所需组件。

| 你手上有 | 在 Kiro Bridge 里怎么操作 |
| --- | --- |
| **账号和密码** | 选「官方登录」，按弹窗提示在浏览器打开授权页。选择对应的[登录方式](https://kiro.dev/docs/getting-started/authentication/)，按提示输入账号和密码并授权。登录成功后自动选中该账号。 |
| **账号 JSON** | 选「导入 JSON…」，粘贴内容或点「选择文件…」，确认导入。导入只保存账号，需要再点目标账号旁的 **「切换」**。 |

### 第二步　点击右上角的按钮

确认目标账号旁显示 **「当前」**。右上角是同一个按钮，文字会随连接状态变化。

1. **「连接桥接」**　点击后等待服务就绪。已经接入过的用户可能直接看到「打开 Claude」。
2. **「接入 Claude」**　保存手头的任务，再点击并确认。Bridge 会请求退出 Claude Desktop 和 CC Switch，备份并更新配置，然后尝试重新打开 Claude Desktop。
3. **「打开 Claude」**　如果 Claude Desktop 没有自动打开，点这个按钮。

在 Claude Desktop 中选择 Kiro 提供的 Claude 模型，开始对话。可选模型取决于账号和当前网络。

## 常用功能

| 你想做的事 | Kiro Bridge 怎么处理 |
| --- | --- |
| 边等边看回复 | 回复逐段显示在 Claude Desktop 里，需要操作项目时，工具请求交回桌面端执行。 |
| 关掉服务后接着聊 | 优先续接 Kiro 会话。无法原生续接时，尝试从客户端发来的历史恢复上下文。 |
| 换个账号继续工作 | 点击账号旁的「切换」，下一次请求会使用该账号。支持导入 Builder ID、Google 和 GitHub 的账号 JSON。 |
| 恢复官方入口 | 接入前会备份桌面配置。macOS 可从菜单选择「恢复 Claude 官方入口」。 |

**开发预览** · 当前提供 macOS 和 Windows 源码构建。Kiro Bridge 是独立开源项目，与 AWS、Kiro 和 Anthropic 无官方隶属关系。

## 从源码构建

先准备 Claude Desktop、Git、Node.js 22+（Windows 用 22.16+）和 Rust/Cargo。两个平台都先运行以下命令，再按自己的系统继续。Node 端无需 `npm install`。

```sh
git clone https://github.com/louchi1984-coder/kiro-bridge.git
cd kiro-bridge
cargo fetch --locked --manifest-path src/cc-switch/Cargo.toml
```

### macOS

1. 准备 Xcode Command Line Tools。可按 [Kiro CLI 官方指南](https://kiro.dev/docs/cli/setup/) 安装依赖，也可以稍后在 Bridge 里点击「安装 Kiro」。
2. 运行 `npm run build:desktop`，生成 `work/desktop-build/Kiro Bridge.app`。构建已包含 Rust 兼容模块。
3. 全新构建时，在项目根目录运行以下命令生成 `work/data/config.json`。这一步只初始化本地配置，无需登录或启动服务。

   ```sh
   node --input-type=module -e "import { loadConfig } from './src/config.js'; await loadConfig()"
   ```
4. 按 [launchd 模板](deploy/com.kirobridge.plist.example) 填写所有 `REPLACE_...` 占位符，保存为 `~/Library/LaunchAgents/com.kirobridge.plist`。使用本机绝对路径，保留模板里的端口和数据目录。模板启用了登录时启动与自动重启。
5. 打开 `Kiro Bridge.app`，按上面的步骤[接入 Claude Desktop](#接入-claude-desktop)。

本机构建使用临时签名，未公证。App 依赖构建时的源码和 Node 路径，请保留它们。编译器决定默认部署目标，也可设置 `MACOSX_DEPLOYMENT_TARGET`。当前 SwiftUI 界面用到了 macOS 12 引入的 API，较早系统的兼容性受限。

### Windows

1. 在 Windows 上准备 .NET Framework C# 编译器，运行 `node src/windows/build.mjs`。
2. 在 `work/windows-build/Kiro-Bridge-Windows-*` 中打开 `Kiro Bridge.exe`。保留整个输出目录，其中包含 Node 和兼容模块，无需 WSL。
3. 如果没有检测到官方 Kiro CLI，点击「安装 Kiro」。添加账号后[接入 Claude Desktop](#接入-claude-desktop)。

Windows 应用默认把数据保存在 `%USERPROFILE%\AppData\Local\KiroBridge\data`。旧版数据、系统代理、停止后台服务和构建细节见 [Windows 指南](src/windows/README.md)。

## 常见问题

**Windows 怎么找到 Claude Desktop？**

先安装 Claude Desktop，无需手动选择 `Claude.exe`。Bridge 通过 Windows 注册的 `claude://` 链接打开应用。如果按钮没反应，按 `Win + R`，输入 `claude://` 并回车，检查系统能否打开 Claude Desktop。详见 [Windows 启动与配置路径](src/windows/README.md#如何找到-claude-desktop)。

**需要固定版本的 Kiro CLI 吗？**

Bridge 按能力检测。它会查找本机的官方 CLI，验证发布者签名、版本输出和 [ACP v2](https://kiro.dev/docs/cli/acp/) 支持。若 CLI 要求登录，实际握手在登录后建立会话时完成。默认构建不包含 CLI。

**找不到 CLI，或者签名校验失败怎么办？**

在管理窗口里点击「安装 Kiro」或「更新 Kiro」。Bridge 会校验官方清单、SHA-256 和签名，把独立副本放在数据目录的 `kiro-cli/` 下并优先使用。系统安装保持原样，打开窗口和刷新状态都不会触发下载。

**请求和凭据去了哪里？**

网关只监听本机回环地址。推理仍会通过 Kiro CLI 发送给上游服务，内容可能包含对话、代码和工具结果。真实请求和历史回放都可能消耗额度。只使用你有权使用的账号，勿公开本地密钥、账号 JSON、令牌、会话或原始日志。

<details>
<summary>开发配置与离线测试</summary>

本地服务支持 `KB_PORT`、`KB_DATA_DIR`、`KB_API_KEY` 和 `KB_MODEL`。`KB_KIRO_COMMAND` 仅用于开发时指定可信的可执行文件，它会跳过自动发现时的签名和能力检查。桥接层不限制进程总数，也不为无工具回合设置时限。

macOS 上先运行 `npm run build:desktop`，再运行 `node --test --test-concurrency=1 test/*.test.js`。默认测试使用模拟 ACP。仅在取得授权后设置 `KB_LIVE=1` 运行真实测试。

</details>

## 参与和许可

遇到问题？欢迎[提交 Issue](https://github.com/louchi1984-coder/kiro-bridge/issues)，附上操作系统、Node 和 Kiro CLI 版本、复现步骤及脱敏后的报错。参与开发前请阅读[贡献说明](docs/OPEN_SOURCE.md)。

项目采用 [GNU AGPL-3.0-only](LICENSE)。感谢 [CC Switch](https://github.com/farion1231/cc-switch) 和 [Kiro Account Manager](https://github.com/chaogei/Kiro-account-manager) 的开源工作。代码来源与许可见[第三方声明](src/desktop/THIRD_PARTY_NOTICES.md)。Kiro CLI 单独适用 [Kiro 官方许可](https://kiro.dev/license/)。
