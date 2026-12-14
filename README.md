<p align="center">
  <img src="assets/kiro-bridge-v1.png" width="92" alt="Kiro Bridge">
</p>
<h1 align="center">Kiro Bridge</h1>
<p align="center">
  <strong>在 Claude Desktop 和 Claude Code 里，用上你的 Kiro 模型。</strong><br>
  A local bridge from the Anthropic Messages API to Kiro CLI.
</p>
<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#claude-code">Claude Code</a> ·
  <a href="#桌面应用">桌面应用</a> ·
  <a href="src/windows/README.md">Windows 指南</a> ·
  <a href="LICENSE">AGPL-3.0</a>
</p>

> 找出这个测试为什么失败，做最小修改，再跑一遍。

在 Claude Code 里照常提出这样的要求。Kiro 负责推理，Claude Code 按你的权限设置读写文件、运行命令。打开桌面窗口，还能看到当前账号、剩余额度和正在运行的任务数。

<p align="center">
  <img src="docs/kiro-bridge-macos.png" width="700" alt="Kiro Bridge 的 macOS 窗口，展示 Claude 连接状态、进行中的任务和四个示例账号的剩余额度"><br>
  <sub>macOS 管理窗口 · 使用虚构账号与示例额度</sub>
</p>

## 日常怎么用

| 你想做的事 | Kiro Bridge 怎么处理 |
| --- | --- |
| 边等边看回复 | 通过本机 Messages API 流式返回文本和工具调用，也支持一次性 JSON 响应。 |
| 关掉服务后接着聊 | 优先续接 Kiro 会话。无法原生续接时，尝试从客户端发来的历史恢复上下文。 |
| 换个账号继续工作 | 支持官方登录和 JSON 导入，可手动查额度、切换账号。支持解析 Builder ID、Google 和 GitHub 凭据。 |
| 临时切回 Claude | 接入前会备份桌面配置。macOS 可从菜单选择「恢复 Claude 官方入口」。 |

**开发预览** · 当前提供 macOS 和 Windows 源码构建。Kiro Bridge 是独立开源项目，与 AWS、Kiro 和 Anthropic 无官方隶属关系。

## 快速开始

先准备 Git、Node.js 22+（Windows 用 22.16+）和 Rust/Cargo。要直接启动本地服务，请先按 [Kiro CLI 官方指南](https://kiro.dev/docs/cli/setup/) 安装并登录。构建 Windows 应用可在下面三行执行完毕后直接跳到 [Windows](#windows)。

```sh
git clone https://github.com/louchi1984-coder/kiro-bridge.git
cd kiro-bridge
cargo fetch --locked --manifest-path src/cc-switch/Cargo.toml
```

构建 Rust 兼容模块并启动服务。Node 端无需 `npm install`。

```sh
npm run build:compat
npm start
```

看到 `listening` 后，保留这个终端。在项目目录另开一个终端，查询可选模型。下方命令只打印模型 ID，无需手动复制密钥。

```sh
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const { apiKey } = JSON.parse(readFileSync("work/data/config.json", "utf8"));
  const res = await fetch("http://127.0.0.1:47810/v1/models", {
    headers: { "x-api-key": apiKey }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  for (const model of (await res.json()).data) console.log(model.id);
'
```

看见模型列表就说明本地接口已连通。模型由 Kiro 根据账号和当前网络返回，列表中可能没有 Claude 系列。

## Claude Code

如果已经安装 Claude Code，在 macOS 的项目目录里运行下面的命令，按提示粘贴上一步的一个模型 ID。连接设置仅对这次启动生效。

```sh
(
  printf '模型 ID > '
  read -r model
  key="$(node -p "require('./work/data/config.json').apiKey")" || exit 1
  export ANTHROPIC_BASE_URL=http://127.0.0.1:47810
  export ANTHROPIC_AUTH_TOKEN="$key" ANTHROPIC_API_KEY="$key"
  claude --model "$model"
)
```

也可以接入其他支持 Anthropic Messages API 的客户端。默认地址为 `http://127.0.0.1:47810`，用 `work/data/config.json` 中首次生成的 `apiKey` 设置 `Authorization: Bearer <key>` 或 `x-api-key`。这里用的是 Bridge 的本地密钥。

| 接口 | 用途 |
| --- | --- |
| `GET /v1/models` | 查询模型 ID |
| `POST /v1/messages` | 请求对话，支持流式输出和工具调用 |
| `POST /v1/messages/count_tokens` | 估算输入 token 数 |
| `GET /bridge/status` | 查看会话和任务数 |

## 桌面应用

两个平台都从[快速开始](#快速开始)的克隆和 `cargo fetch` 步骤开始。管理窗口与 `npm start` 共用默认端口，切换前请先在运行 `npm start` 的终端按 `Ctrl+C`。

### macOS

1. 首次使用先按[快速开始](#快速开始)启动一次服务，生成 `work/data/config.json` 并确认能列出模型，然后停止该服务。
2. 准备 Xcode Command Line Tools，运行 `npm run build:desktop`。产物位于 `work/desktop-build/Kiro Bridge.app`。
3. 按 [launchd 模板](deploy/com.kirobridge.plist.example) 填写所有 `REPLACE_...` 占位符，保存为 `~/Library/LaunchAgents/com.kirobridge.plist`。使用本机绝对路径，保留模板里的端口和数据目录。模板启用了登录时启动与自动重启。
4. 打开 App，点击「连接桥接」。等服务就绪，保存手头的任务，再点击「接入 Claude」。这一步会请求退出 Claude Desktop 和 CC Switch，并写入桌面连接配置。

本机构建使用临时签名，未公证。App 依赖构建时的源码和 Node 路径，请保留它们。编译器决定默认部署目标，也可设置 `MACOSX_DEPLOYMENT_TARGET`。当前 SwiftUI 界面用到了 macOS 12 引入的 API，较早系统的兼容性受限。

### Windows

1. 在 Windows 上准备 .NET Framework C# 编译器，运行 `node src/windows/build.mjs`。
2. 在 `work/windows-build/Kiro-Bridge-Windows-*` 中打开 `Kiro Bridge.exe`。保留整个输出目录，其中包含 Node 和兼容模块，无需 WSL。
3. 按提示准备好 Kiro CLI，添加账号并切换到要使用的账号，依次点击「连接桥接」和「接入 Claude」。

Windows 应用默认把数据保存在 `%USERPROFILE%\AppData\Local\KiroBridge\data`。旧版数据、系统代理、停止后台服务和构建细节见 [Windows 指南](src/windows/README.md)。

## 常见问题

**需要固定版本的 Kiro CLI 吗？**

Bridge 按能力检测。它会查找本机的官方 CLI，验证发布者签名、版本输出和 [ACP v2](https://kiro.dev/docs/cli/acp/) 支持。若 CLI 要求登录，实际握手在登录后建立会话时完成。默认构建不包含 CLI。

**找不到 CLI，或者签名校验失败怎么办？**

在管理窗口里点击「安装 Kiro」或「更新 Kiro」。Bridge 会校验官方清单、SHA-256 和签名，把独立副本放在数据目录的 `kiro-cli/` 下并优先使用。系统安装保持原样，打开窗口和刷新状态都不会触发下载。

**请求和凭据去了哪里？**

网关只监听本机回环地址。推理仍会通过 Kiro CLI 发送给上游服务，内容可能包含对话、代码和工具结果。真实请求和历史回放都可能消耗额度。只使用你有权使用的账号，勿公开本地密钥、账号 JSON、令牌、会话或原始日志。

<details>
<summary>开发配置与离线测试</summary>

命令行服务支持 `KB_PORT`、`KB_DATA_DIR`、`KB_API_KEY` 和 `KB_MODEL`。`KB_KIRO_COMMAND` 仅用于开发时指定可信的可执行文件，它会跳过自动发现时的签名和能力检查。桥接层不限制进程总数，也不为无工具回合设置时限。

macOS 上先运行 `npm run build:desktop`，再运行 `node --test --test-concurrency=1 test/*.test.js`。默认测试使用模拟 ACP。仅在取得授权后设置 `KB_LIVE=1` 运行真实测试。

</details>

## 参与和许可

遇到问题？欢迎[提交 Issue](https://github.com/louchi1984-coder/kiro-bridge/issues)，附上操作系统、Node 和 Kiro CLI 版本、复现步骤及脱敏后的报错。参与开发前请阅读[贡献说明](docs/OPEN_SOURCE.md)。

项目采用 [GNU AGPL-3.0-only](LICENSE)。感谢 [CC Switch](https://github.com/farion1231/cc-switch) 和 [Kiro Account Manager](https://github.com/chaogei/Kiro-account-manager) 的开源工作。代码来源与许可见[第三方声明](src/desktop/THIRD_PARTY_NOTICES.md)。Kiro CLI 单独适用 [Kiro 官方许可](https://kiro.dev/license/)。
