import AppKit
import SwiftUI
import UniformTypeIdentifiers

struct Account: Decodable, Identifiable, Equatable {
    var id: String
    var email: String
    var provider: String
    var warning: String?
    var loginState: String?
    var loginError: String?
}
struct AccountUsage: Decodable, Equatable { var summary: String; var checkedAt: String }
struct BridgeState: Decodable, Equatable {
    var accountId: String?
    var accountIds: [String]?
    var failedImports: Int?
    var usage: AccountUsage?
    var account: String?
    var accountStorage: String?
    var bridge: String?
    var serviceLoaded: Bool?
    var pid: Int?
    var desktop: String?
    var claudeRunning: Bool?
    var baseUrl: String?
    var maxProcesses: Int?
    var sessions: Int?
    var active: Int?
    var message: String?
    var quit: Bool?
    var accounts: [Account]?
    var currentAccount: Account?
    var accountOperation: String?
    var accountBusy: Bool?
    var perAccountAuth: Bool?
    var effortControl: Bool?
    var kiroVersion: String?
    var kiroManaged: Bool?
    var kiroMissing: Bool?
}
struct Reply: Decodable { var ok: Bool; var data: BridgeState?; var error: String? }
struct LaunchSettings: Decodable { var root: String; var node: String; var kiroResource: String? }
struct PreviewSnapshot: Decodable {
    var state: BridgeState
    var usage: [String: AccountUsage]?
    var usageText: [String: String]?
    var notice: String?
    var importNotice: String?
    var importFailed: Bool?
}

final class BridgeModel: ObservableObject {
    @Published var state = BridgeState()
    @Published var accounts: [Account] = []
    @Published var current: Account?
    @Published var accountOperation: String?
    @Published var accountBusy = false
    @Published var perAccountAuth = false
    @Published var busy = false
    @Published var notice = ""
    @Published var failed = false
    @Published var importNotice: String?
    @Published var importFailed = false
    @Published var usageText: [String: String] = [:]
    var allowQuit = false
    var showingImport = false
    var refreshing = false
    var refreshGeneration = 0
    var lastRefresh = Date.distantPast
    let preview: Bool
    init(preview: Bool = false) {
        self.preview = preview
        if preview {
            state = BridgeState(account: "logged_in", bridge: "ready", serviceLoaded: true, desktop: "bridge", claudeRunning: true, baseUrl: "http://127.0.0.1:47810", maxProcesses: 1, sessions: 0, active: 0)
            accounts = [Account(id: "demo-a", email: "personal@example.com", provider: "Builder ID"), Account(id: "demo-b", email: "work@example.com", provider: "Builder ID")]
            current = accounts[0]
            state.effortControl = true
            state.kiroManaged = true
            state.kiroVersion = nil
            notice = "界面预览 · 示例账号与状态"
            usageText["demo-a"] = "KIRO PRO\n积分：已用 100.25 · 套餐额度 1,000\n查询时间：15:25（示例）"
            usageText["demo-b"] = "KIRO PRO+\n积分：已用 2,000 · 套餐额度 2,000\n重置：2026-11-01\n查询时间：15:25（示例）"
        }
    }
    var savedCurrent: Bool { accounts.contains { $0.id == current?.id } }
    var rows: [Account] {
        var result = accounts
        if let current, !savedCurrent { result.insert(current, at: 0) }
        return result.sorted { ($0.id == current?.id ? 0 : 1) < ($1.id == current?.id ? 0 : 1) }
    }
    func loadPreview(_ path: String) throws {
        let snapshot = try JSONDecoder().decode(PreviewSnapshot.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        state = snapshot.state; accounts = state.accounts ?? []; current = state.currentAccount
        perAccountAuth = state.perAccountAuth ?? false; accountOperation = state.accountOperation; accountBusy = state.accountBusy ?? false
        usageText = snapshot.usageText ?? [:]
        for (id, value) in snapshot.usage ?? [:] { usageText[id] = value.summary + "\n查询时间：" + usageTimestamp(value.checkedAt) }
        notice = snapshot.notice ?? "界面预览 · 不执行账号操作"
        importNotice = snapshot.importNotice; importFailed = snapshot.importFailed ?? false
    }
    func importAccount() {
        guard !busy, !preview, !showingImport else { return }
        let alert = NSAlert()
        alert.messageText = "导入 Kiro 账号 JSON"
        alert.informativeText = "粘贴账号 JSON（⌘V），或选择 Kiro Account Manager 导出文件。支持多个账号，导入后自动保存，当前账号不变。"
        alert.addButton(withTitle: "导入")
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "选择文件…")
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 510, height: 240))
        scroll.hasVerticalScroller = true; scroll.borderType = .bezelBorder
        let editor = NSTextView(frame: scroll.bounds)
        editor.isRichText = false
        editor.isAutomaticQuoteSubstitutionEnabled = false
        editor.isAutomaticDashSubstitutionEnabled = false
        editor.isAutomaticSpellingCorrectionEnabled = false
        editor.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        editor.textContainerInset = NSSize(width: 8, height: 8)
        editor.autoresizingMask = [.width]
        editor.isVerticallyResizable = true
        editor.textContainer?.widthTracksTextView = true
        editor.setAccessibilityLabel("账号 JSON")
        scroll.documentView = editor; alert.accessoryView = scroll
        alert.window.initialFirstResponder = editor
        showingImport = true
        let choice = alert.runModal()
        showingImport = false
        let text = editor.string
        editor.string = ""
        if choice == .alertThirdButtonReturn { importAccountFile(); return }
        guard choice == .alertFirstButtonReturn else { return }
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf8.count <= 1024 * 1024 else {
            importNotice = "请粘贴完整 JSON，内容不能超过 1 MB。"; importFailed = true; return
        }
        perform("importAccountText", input: text)
    }
    func importAccountFile() {
        let panel = NSOpenPanel()
        panel.title = "导入 Kiro 账号 JSON"
        panel.message = "导入后保存在本机；当前账号不变，点击切换后使用。"
        panel.allowedContentTypes = [.json, .plainText]
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.prompt = "导入"
        showingImport = true
        let choice = panel.runModal()
        showingImport = false
        guard choice == .OK, let url = panel.url else { return }
        perform("importAccount", argument: url.path)
    }
    static func backend(_ name: String, _ arg: String?, input: String? = nil) -> Reply {
        do {
            guard let config = Bundle.main.url(forResource: "launcher", withExtension: "json") else { throw NSError(domain: "launcher", code: 1) }
            let settings = try JSONDecoder().decode(LaunchSettings.self, from: Data(contentsOf: config))
            let process = Process(); let pipe = Pipe()
            process.executableURL = URL(fileURLWithPath: settings.node)
            process.arguments = [settings.root + "/src/desktop/control.mjs", name, settings.root] + (arg.map { [$0] } ?? [])
            process.currentDirectoryURL = URL(fileURLWithPath: settings.root)
            if let relative = settings.kiroResource, let resources = Bundle.main.resourceURL {
                var environment = ProcessInfo.processInfo.environment
                environment["KB_BUNDLED_KIRO"] = resources.appendingPathComponent(relative).path
                environment["KIRO_NO_AUTO_UPDATE"] = "1"
                process.environment = environment
            }
            process.standardOutput = pipe; process.standardError = FileHandle.nullDevice
            let inputPipe = input == nil ? nil : Pipe()
            process.standardInput = inputPipe ?? nil
            try process.run()
            if let inputPipe, let input {
                try inputPipe.fileHandleForWriting.write(contentsOf: Data(input.utf8))
                try inputPipe.fileHandleForWriting.close()
            }
            let output = pipe.fileHandleForReading.readDataToEndOfFile(); process.waitUntilExit()
            return try JSONDecoder().decode(Reply.self, from: output)
        } catch { return Reply(ok: false, error: "无法读取助手后端，请检查项目目录和 Node.js。") }
    }
    // Query balances only on explicit refresh, import, or account switch.
    @Published var usageGood: [String: String] = [:]
    @Published var usageFetching = Set<String>()
    func receiveUsage(_ reply: Reply, id: String) {
        usageFetching.remove(id)
        guard rows.contains(where: { $0.id == id }) else { return }
        if reply.ok, reply.data?.accountId == id, let usage = reply.data?.usage {
            let text = usage.summary + "\n查询时间：" + usageTimestamp(usage.checkedAt)
            usageGood[id] = text; usageText[id] = text
        } else { usageText[id] = usageRefreshFailure(previous: usageGood[id], reason: reply.error ?? "额度查询失败。") }
    }
    func refreshUsage(only: [String]? = nil) {
        guard !preview, !busy, !accountBusy, accountOperation == nil, !showingImport else { return }
        let ids = rows.filter { (!perAccountAuth || $0.loginState == "ready") && (only == nil || only!.contains($0.id)) }.map { $0.id }.filter { id in
            !usageFetching.contains(id)
        }
        guard !ids.isEmpty else { return }
        for id in ids { usageFetching.insert(id) }
        DispatchQueue.global(qos: .utility).async {
            for id in ids {
                let reply = Self.backend("accountUsage", id)
                DispatchQueue.main.async {
                    self.receiveUsage(reply, id: id)
                }
            }
        }
    }
    func refreshIfVisible() {
        guard NSApp.isActive, NSApp.windows.contains(where: { $0.isVisible && !$0.isMiniaturized }) else { return }
        perform(accountOperation == nil ? "runtime" : "status")
    }
    func receiveAccounts(_ data: BridgeState) {
        if accounts != (data.accounts ?? []) { accounts = data.accounts ?? [] }
        if current != data.currentAccount { current = data.currentAccount }
        if accountOperation != data.accountOperation { accountOperation = data.accountOperation }
        if accountBusy != (data.accountBusy ?? false) { accountBusy = data.accountBusy ?? false }
        if perAccountAuth != (data.perAccountAuth ?? false) { perAccountAuth = data.perAccountAuth ?? false }
    }
    func loadAccounts() {
        guard !preview, !busy, !showingImport else { return }
        let generation = refreshGeneration
        DispatchQueue.global(qos: .userInitiated).async {
            let reply = Self.backend("accounts", nil)
            DispatchQueue.main.async {
                guard generation == self.refreshGeneration, !self.busy else { return }
                if reply.ok, let data = reply.data {
                    self.receiveAccounts(data)
                } else { self.notice = reply.error ?? "无法读取本地账号"; self.failed = true }
            }
        }
    }
    func perform(_ action: String, argument: String? = nil, input: String? = nil) {
        guard !busy, !preview, !showingImport else { return }
        let readOnly = action == "status" || action == "runtime"
        if readOnly {
            guard !refreshing, Date().timeIntervalSince(lastRefresh) >= 5 else { return }
            refreshing = true; lastRefresh = Date()
        }
        let importing = action == "importAccount" || action == "importAccountText"
        let confirmations: [String: (String, String)] = [
            "updateKiro": (state.kiroMissing == true ? "安装 Kiro CLI？" : "更新 Kiro CLI？", "从官方下载并校验，保存到 Bridge 专用目录。系统里的 CLI 保持不变。运行中的桥接会在更新后重启。"),
            "stop": ("停止桥接？", "Claude 将暂时无法使用 Kiro，进行中的请求会中断。"),
            "restart": ("重启桥接？", "进行中的请求会中断，完成的聊天记录会保留。"),
            "connect": ("将 Claude 接入 Kiro？", "请先完成 Claude 中正在运行的任务。助手将正常退出 Claude 和 CC Switch，备份配置并写入 Kiro 接入，然后重新打开 Claude。"),
            "official": ("恢复官方入口？", "请先退出 Claude 和 CC Switch。修改前会备份配置。"),
            "addAccount": ("使用 Kiro 官方登录？", "会暂时停止桥接并打开官方登录终端。授权完成后自动保存并使用这个账号；取消会恢复之前账号。"),
            "switchAccount": ("切换 Kiro 账号？", "桥接将短暂停止，并切换桥接自己的登录。已完成的聊天保留，下一条消息使用所选账号；可能需要重新同步历史。"),
            "logoutAccount": ("退出当前 Kiro 账号？", "停止桥接，调用 Kiro 官方登出，并移除这个账号保存的登录。之后需重新授权；其他账号保留。"),
            "removeAccount": ("移除已保存的账号？", "删除这个账号在本机保存的登录。当前账号不变。"),
            "recoverAccount": ("恢复账号操作？", perAccountAuth ? "取消未完成的新账号登录，保留原账号；未完成的退出操作会继续退出。请先结束登录终端。" : "添加或切换失败会恢复之前登录；未完成的登出会继续完成登出。请确保登录终端已经结束。"),
            "stopAndQuit": ("停止服务并退出？", "47810 后台服务也会停止，进行中的请求会中断。已保存的账号和聊天记录保留。")
        ]
        if let (title, detail) = confirmations[action], !(action == "switchAccount" && perAccountAuth) {
            let alert = NSAlert(); alert.messageText = title; alert.informativeText = detail
            alert.addButton(withTitle: "继续"); alert.addButton(withTitle: "取消")
            guard alert.runModal() == .alertFirstButtonReturn else { return }
        }
        if !readOnly { busy = true; refreshGeneration += 1 }
        let generation = refreshGeneration
        if importing { importNotice = "正在导入账号…"; importFailed = false; notice = ""; failed = false }
        else if !readOnly { importNotice = nil }
        if action == "updateKiro" { notice = "正在检查并下载 Kiro CLI，可能需要几分钟…"; failed = false }
        DispatchQueue.global(qos: .userInitiated).async {
            func call(_ name: String, _ arg: String? = nil, input: String? = nil) -> Reply { Self.backend(name, arg, input: input) }
            let reply = call(action, action == "connect" ? "close-apps" : argument, input: input)
            if importing {
                DispatchQueue.main.async {
                    self.importFailed = !reply.ok || (reply.data?.failedImports ?? 0) > 0
                    if self.importFailed {
                        self.importNotice = reply.ok ? reply.data?.message ?? "导入未完成。" : reply.error ?? "导入失败，请重试。"
                    } else {
                        let count = reply.data?.accountIds?.count ?? (reply.data?.accountId == nil ? 0 : 1)
                        self.importNotice = count > 0 ? "已导入 \(count) 个账号" : "账号已导入"
                    }
                }
            }
            let switched = action == "switchAccount" && reply.ok && reply.data?.currentAccount != nil
            let status = importing ? Reply(ok: true) : readOnly ? reply : call(switched ? "runtime" : "status")
            let accountReply = action == "runtime" || (importing && !reply.ok) ? Reply(ok: true) : switched ? reply : call("accounts")
            let usageIds: [String] = !reply.ok ? [] : importing
                ? reply.data?.accountIds ?? (reply.data?.accountId.map { [$0] } ?? [])
                : switched ? reply.data?.currentAccount.map { [$0.id] } ?? [] : []
            DispatchQueue.main.async {
                if readOnly {
                    self.refreshing = false
                    guard generation == self.refreshGeneration, !self.busy else { return }
                } else { self.busy = false }
                if status.ok, var data = status.data {
                    if action == "runtime" { data.account = self.state.account }
                    if self.state != data { self.state = data }
                }
                if accountReply.ok, let data = accountReply.data {
                    self.receiveAccounts(data)
                }
                if !usageIds.isEmpty { self.refreshUsage(only: usageIds) }
                if reply.ok {
                    if reply.data?.quit == true { self.allowQuit = true; NSApp.terminate(nil); return }
                    if !readOnly && !importing { self.notice = reply.data?.message ?? "操作完成。"; self.failed = false }
                    if !accountReply.ok {
                        let text = accountReply.error ?? "无法读取账号"
                        if self.notice != text { self.notice = text }; if !self.failed { self.failed = true }
                    }
                } else if !importing {
                    let text = reply.error ?? "操作失败，请重试。"
                    if self.notice != text { self.notice = text }; if !self.failed { self.failed = true }
                    if !readOnly {
                        let alert = NSAlert(); alert.alertStyle = .warning; alert.messageText = "操作未完成"
                        alert.informativeText = self.notice; alert.addButton(withTitle: "知道了"); alert.runModal()
                    }
                }
            }
        }
    }
}

private let pine = Color(red: 0.12, green: 0.34, blue: 0.27)
private let ink = Color(red: 0.15, green: 0.19, blue: 0.18)
private let muted = Color(red: 0.35, green: 0.40, blue: 0.37)
private let paper = Color(red: 0.97, green: 0.97, blue: 0.95)


struct BridgeView: View {
    @ObservedObject var model: BridgeModel
    @State private var warningAccountID: String?
    let timer = Timer.publish(every: 20, on: .main, in: .common).autoconnect()
    var connected: Bool { model.state.bridge == "ready" && model.state.desktop == "bridge" }
    func button(_ title: String, _ action: String, argument: String? = nil, primary: Bool = false) -> some View {
        Button { model.perform(action, argument: argument) } label: {
            Text(title).font(.system(size: 12, weight: .medium)).padding(.horizontal, 13).padding(.vertical, 9)
                .foregroundColor(primary ? .white : ink)
                .background(primary ? pine : Color.white, in: RoundedRectangle(cornerRadius: 7))
                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(primary ? pine : ink.opacity(0.13)))
        }.buttonStyle(.plain).disabled(model.busy)
    }
    func statusLine(_ title: String, _ detail: String, ready: Bool) -> some View {
        HStack(spacing: 9) {
            Circle().fill(ready ? pine : Color.orange).frame(width: 6, height: 6)
            Text(title).font(.system(size: 12)).foregroundColor(muted)
            Spacer()
            Text(detail).font(.system(size: 12, weight: .medium))
        }
    }
    @ViewBuilder func usageBar(_ u: ParsedUsage, accountID: String) -> some View {
        if u.hasBar, let used = u.used, let limit = u.limit {
            let frac = u.fraction
            let tint: Color = frac >= 1 ? Color.gray : frac >= 0.8 ? .orange : pine
            VStack(alignment: .leading, spacing: 5) {
                Text(frac >= 1 ? "已用完" : "剩余 " + formatCredits(u.remaining)).font(.system(size: 12, weight: .medium)).foregroundColor(frac >= 1 ? muted : ink)
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(ink.opacity(0.08))
                        Capsule().fill(tint).frame(width: max(geo.size.width * frac, frac > 0 ? 4 : 0))
                    }
                }.frame(height: 5)
                Text(formatCredits(used) + " / " + formatCredits(limit)).font(.system(size: 11, design: .monospaced)).foregroundColor(muted)
            }
        } else {
            HStack(spacing: 5) {
                Button { model.refreshUsage(only: [accountID]) } label: {
                    Image(systemName: "arrow.clockwise").font(.system(size: 12)).frame(width: 22, height: 22)
                }.buttonStyle(.borderless).foregroundColor(pine)
                    .help("查询此账号额度").accessibilityLabel("查询此账号额度")
                    .disabled(model.busy || model.accountBusy || model.accountOperation != nil || model.usageFetching.contains(accountID))
                Text("额度待查询").font(.system(size: 11)).foregroundColor(muted)
            }
        }
    }
    @ViewBuilder func usageNotes(_ u: ParsedUsage) -> some View {
        let visible = u.extras.filter { line in !["重置：", "查询时间：", "超额用量：", "超额使用："].contains(where: { line.hasPrefix($0) }) }
        ForEach(Array(visible.enumerated()), id: \.offset) { _, line in
            Text(line).font(.system(size: 11)).foregroundColor(line.hasPrefix("本次刷新失败：") ? .red : muted).fixedSize(horizontal: false, vertical: true)
        }
        if let f = u.failure {
            Label("刷新失败，保留上次结果：" + f, systemImage: "exclamationmark.triangle").font(.system(size: 11)).foregroundColor(.red).fixedSize(horizontal: false, vertical: true)
        }
    }
    var statusText: String {
        if model.state.bridge == nil { return "读取状态…" }
        var text = connected ? "已接入 Claude" : model.state.bridge == "ready" ? "服务运行中，未接入 Claude" : model.state.serviceLoaded == true ? "服务启动中" : "服务未运行"
        if let active = model.state.active, active > 0 { text += " · \(active) 个任务进行中" }
        return text
    }
    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                if let url = Bundle.main.url(forResource: "KiroBridge", withExtension: "icns"), let icon = NSImage(contentsOf: url) {
                    Image(nsImage: icon).resizable().frame(width: 40, height: 40)
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text("Kiro Bridge").font(.system(size: 18, weight: .semibold))
                    HStack(spacing: 6) {
                        Circle().fill(connected ? pine : (model.state.bridge == nil ? muted : Color.orange)).frame(width: 7, height: 7)
                        Text(statusText).font(.system(size: 12)).foregroundColor(muted)
                    }
                }
                Spacer()
                if model.busy { ProgressView().controlSize(.small) }
                if model.state.bridge != "ready" {
                    button("连接桥接", "start", primary: true).disabled(model.state.kiroMissing == true || model.state.serviceLoaded == true || model.accountOperation != nil)
                } else if model.state.desktop != "bridge" {
                    button("接入 Claude", "connect", primary: true)
                } else {
                    button("打开 Claude", "openClaude", primary: true)
                }
                Menu {
                    Button("查看日志") { model.perform("openLogs") }
                    Button("恢复 Claude 官方入口") { model.perform("official") }
                    if model.state.serviceLoaded == true {
                        Divider()
                        Button("重启服务") { model.perform("restart") }
                        Button("停止服务") { model.perform("stop") }
                    }
                    Divider()
                    Button("停止服务并退出") { model.perform("stopAndQuit") }
                } label: { Image(systemName: "ellipsis.circle").font(.system(size: 18)).foregroundColor(muted) }
                    .menuStyle(.borderlessButton).hideMenuIndicator().frame(width: 26)
            }.padding(.horizontal, 24).padding(.vertical, 16)
            Divider()
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 10) {
                    Text("账号").font(.system(size: 15, weight: .semibold))
                    Text("\(model.rows.count)").font(.system(size: 12, design: .monospaced)).foregroundColor(muted)
                    Spacer()
                    Button { model.refreshUsage() } label: { Image(systemName: "arrow.clockwise").font(.system(size: 13)) }
                        .buttonStyle(.plain).foregroundColor(muted).help("刷新所有账号额度")
                        .disabled(model.busy || model.accountOperation != nil || model.accountBusy)
                    Menu {
                        Button("官方登录") { model.perform("addAccount") }
                        Button("导入 JSON…") { model.importAccount() }
                    } label: {
                        Label("添加账号", systemImage: "plus").font(.system(size: 12, weight: .medium))
                    }.menuStyle(.borderlessButton).hideMenuIndicator().fixedSize()
                        .disabled(model.busy || model.accountOperation != nil || model.accountBusy)
                }
                if model.accountOperation != nil {
                    HStack(spacing: 10) {
                        Image(systemName: "exclamationmark.circle").foregroundColor(.orange)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(model.accountOperation == "logout" ? "退出账号尚未完成" : model.accountBusy ? "正在登录新账号" : "上次账号操作未完成").font(.system(size: 12, weight: .medium))
                            Text(model.accountBusy ? "在登录终端完成授权，或按 Control-C 取消。" : model.perAccountAuth ? "新账号登录可取消恢复；未完成的退出将继续处理。" : "先完成恢复，再继续操作。").font(.system(size: 11)).foregroundColor(muted).fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer()
                        button("恢复账号操作", "recoverAccount").disabled(model.accountBusy)
                    }.padding(12).background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 9))
                }
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        if let notice = model.importNotice {
                            Text(notice).font(.system(size: 12)).foregroundColor(model.importFailed ? .red : pine).fixedSize(horizontal: false, vertical: true).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                        }
                        if model.rows.isEmpty {
                            VStack(spacing: 10) {
                                Image(systemName: "person.crop.circle.badge.plus").font(.system(size: 30)).foregroundColor(muted)
                                Text("添加一个 Kiro 账号").font(.system(size: 14, weight: .medium))
                                Text("官方登录或导入 JSON，完成后自动保存。").font(.system(size: 12)).foregroundColor(muted)
                            }.frame(maxWidth: .infinity).padding(.vertical, 70)
                        }
                        ForEach(model.rows) { account in
                            let selected = account.id == model.current?.id
                            let needsLogin = model.perAccountAuth && account.loginState != "ready"
                            let usage = ParsedUsage(model.usageText[account.id] ?? "")
                            let locked = model.accountOperation != nil || model.accountBusy
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 10) {
                                    Text(String(account.email.prefix(1)).uppercased()).font(.system(size: 14, weight: .semibold)).foregroundColor(selected ? pine : muted)
                                        .frame(width: 32, height: 32).background(selected ? pine.opacity(0.12) : ink.opacity(0.05), in: Circle())
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(account.email).font(.system(size: 13, weight: .medium)).lineLimit(1).truncationMode(.middle).help(account.email)
                                        HStack(spacing: 5) {
                                            Text(account.provider + (usage.plan.map { " · " + $0 } ?? "")).font(.system(size: 11)).foregroundColor(muted).lineLimit(1)
                                            if let warning = account.warning, !warning.isEmpty {
                                                Button { warningAccountID = account.id } label: {
                                                    Image(systemName: "exclamationmark.circle").foregroundColor(.orange)
                                                }.buttonStyle(.plain).help("查看账号提示").accessibilityLabel("查看账号提示")
                                                    .popover(isPresented: Binding(get: { warningAccountID == account.id }, set: { if !$0 { warningAccountID = nil } })) {
                                                        Text(warning).font(.system(size: 12)).textSelection(.enabled).padding(16).frame(maxWidth: 360, alignment: .leading)
                                                    }
                                            }
                                        }
                                    }.frame(minWidth: 100, maxWidth: .infinity, alignment: .leading)
                                    Group {
                                        if needsLogin { Text("需重新登录").font(.system(size: 12, weight: .medium)).foregroundColor(.orange) }
                                        else { usageBar(usage, accountID: account.id) }
                                    }.frame(width: 140, alignment: .leading)
                                    Group {
                                        if selected {
                                            Text("当前").font(.system(size: 12, weight: .medium)).foregroundColor(pine).fixedSize()
                                                .padding(.horizontal, 10).padding(.vertical, 5).background(pine.opacity(0.12), in: Capsule())
                                        } else {
                                            button("切换", "switchAccount", argument: account.id).disabled(locked || needsLogin).help(needsLogin ? "先从账号菜单移除记录，再重新导入或官方登录。" : "选择此账号用于新会话")
                                        }
                                    }.frame(width: 88, alignment: .trailing)
                                    Menu {
                                        if selected { Button("退出账号…") { model.perform("logoutAccount") } }
                                        else { Button("移除账号…") { model.perform("removeAccount", argument: account.id) } }
                                    } label: { Image(systemName: "ellipsis").foregroundColor(muted) }
                                        .menuStyle(.borderlessButton).hideMenuIndicator().frame(width: 20).disabled(locked)
                                }
                                if needsLogin {
                                    if let reason = account.loginError { Text(reason).font(.system(size: 12)).foregroundColor(.red).fixedSize(horizontal: false, vertical: true) }
                                    Text(selected ? "先切换到可用账号，再移除此记录并重新导入或官方登录。" : "在账号菜单移除此记录后，重新导入 JSON 或使用官方登录。").font(.system(size: 11)).foregroundColor(muted).fixedSize(horizontal: false, vertical: true)
                                } else { usageNotes(usage) }
                            }.padding(.horizontal, 14).padding(.vertical, 12)
                                .background(Color.white, in: RoundedRectangle(cornerRadius: 10))
                                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(selected ? pine.opacity(0.6) : ink.opacity(0.10), lineWidth: 1))
                        }
                    }
                }
                HStack(spacing: 10) {
                    Image(systemName: "lock").font(.system(size: 11)).foregroundColor(muted)
                        .help(model.state.accountStorage == "file" ? "凭据存于本机私有文件，仅当前用户可读写。" : "凭据存于本机钥匙串。")
                        .accessibilityLabel(model.state.accountStorage == "file" ? "凭据存于本机私有文件" : "凭据存于本机钥匙串")
                    Spacer()
                    if model.state.kiroMissing != nil || model.preview {
                        Text("Kiro CLI " + (model.state.kiroMissing == true ? "未安装" : model.state.kiroVersion ?? "本机")).font(.system(size: 11, design: .monospaced)).foregroundColor(muted)
                        button(model.state.kiroMissing == true ? "安装 Kiro" : "更新 Kiro", "updateKiro")
                    }
                }
            }.padding(.horizontal, 24).padding(.vertical, 18).frame(maxWidth: .infinity, maxHeight: .infinity)
            if !model.notice.isEmpty && model.notice != model.importNotice {
                Divider()
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: model.failed ? "exclamationmark.circle.fill" : "info.circle").padding(.top, 1)
                    Text(model.notice).font(.system(size: 11)).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }.foregroundColor(model.failed ? .red : muted).padding(.horizontal, 24).padding(.vertical, 12).frame(minHeight: 44)
            }
        }.frame(minWidth: 640, idealWidth: 700, maxWidth: .infinity, minHeight: 480, idealHeight: 640, maxHeight: .infinity).background(paper).foregroundColor(ink).preferredColorScheme(.light)
            .onAppear { if !model.preview { model.loadAccounts(); model.perform("runtime") } }
            .onReceive(timer) { _ in model.refreshIfVisible() }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in model.loadAccounts(); model.refreshIfVisible() }
    }
}

extension View {
    @ViewBuilder func hideMenuIndicator() -> some View {
        if #available(macOS 12.0, *) { self.menuIndicator(.hidden) } else { self }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    let model: BridgeModel
    init(model: BridgeModel = BridgeModel()) { self.model = model; super.init() }
    func applicationDidFinishLaunching(_ notification: Notification) {
        let content = NSHostingView(rootView: BridgeView(model: model))
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 700, height: 640), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.contentMinSize = NSSize(width: 640, height: 480)
        window.title = "Kiro Bridge"; window.contentView = content; window.center(); window.makeKeyAndOrderFront(nil)
        let menu = NSMenu(); let appItem = NSMenuItem(); menu.addItem(appItem)
        let appMenu = NSMenu(); appMenu.addItem(withTitle: "停止服务并退出 Kiro Bridge", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu; NSApp.mainMenu = menu
        let editItem = NSMenuItem(); menu.addItem(editItem)
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        NSApp.activate(ignoringOtherApps: true)
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if model.allowQuit || model.preview { return .terminateNow }
        model.perform("stopAndQuit")
        return .terminateCancel
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil); return true
    }
}

@main enum Main {
    static func main() {
        let app = NSApplication.shared
        let args = CommandLine.arguments
        if args.count >= 3 && args[1] == "--snapshot" {
            let model = BridgeModel(preview: true)
            if args.count >= 4 { do { try model.loadPreview(args[3]) } catch { fputs("Cannot read preview snapshot\n", stderr); exit(1) } }
            let width = args.count >= 6 ? max(Double(args[4]) ?? 700, 640) : 700
            let height = args.count >= 6 ? max(Double(args[5]) ?? 640, 480) : 640
            let host = NSHostingView(rootView: BridgeView(model: model))
            host.frame = NSRect(x: 0, y: 0, width: width, height: height); host.layoutSubtreeIfNeeded()
            guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(width * 2), pixelsHigh: Int(height * 2), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { exit(1) }
            bitmap.size = NSSize(width: width, height: height)
            host.cacheDisplay(in: host.bounds, to: bitmap)
            guard let data = bitmap.representation(using: .png, properties: [:]) else { exit(1) }
            do { try data.write(to: URL(fileURLWithPath: CommandLine.arguments[2])) } catch { exit(1) }
            return
        }
        let preview = args.count == 3 && args[1] == "--preview"
        let model = BridgeModel(preview: preview)
        if preview { do { try model.loadPreview(args[2]) } catch { exit(1) } }
        let delegate = AppDelegate(model: model); app.delegate = delegate
        app.setActivationPolicy(.regular); app.run()
        withExtendedLifetime(delegate) {}
    }
}
