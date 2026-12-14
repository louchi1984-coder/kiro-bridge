import Foundation

struct ParsedUsage {
    var plan: String?
    var used: Double?
    var limit: Double?
    var reset: String?
    var checked: String?
    var failure: String?
    var extras: [String] = []
    var hasBar: Bool { used != nil && (limit ?? 0) > 0 }
    var fraction: Double { hasBar ? min(max(used! / limit!, 0), 1) : 0 }
    var remaining: Double { hasBar ? max(limit! - used!, 0) : 0 }
    init(_ text: String) {
        let lines = text.split(separator: "\n").map(String.init)
        func number(_ s: Substring) -> Double? {
            guard let n = Double(s.replacingOccurrences(of: ",", with: "").trimmingCharacters(in: .whitespaces)), n.isFinite, n >= 0 else { return nil }
            return n
        }
        for (i, line) in lines.enumerated() {
            if line.hasPrefix("积分：已用 "), let dot = line.range(of: " · 套餐额度 ") {
                used = number(line[line.range(of: "已用 ")!.upperBound..<dot.lowerBound]); limit = number(line[dot.upperBound...])
            } else if line.hasPrefix("重置：") { reset = String(line.dropFirst(3)) }
            else if line.hasPrefix("查询时间：") { checked = String(line.dropFirst(5)) }
            else if line.hasPrefix("本次刷新失败：") { failure = String(line.dropFirst(7)) }
            else if i == 0 && line.hasPrefix("KIRO ") { plan = line }
            else { extras.append(line) }
        }
        // Preserve unrecognized service text rather than inventing a balance.
        if used == nil || limit == nil {
            used = nil; limit = nil; plan = nil; reset = nil; checked = nil; failure = nil; extras = lines
        }
    }
}

func formatCredits(_ value: Double) -> String {
    let f = NumberFormatter(); f.locale = Locale(identifier: "zh_CN")
    f.numberStyle = .decimal; f.maximumFractionDigits = 2
    return f.string(from: NSNumber(value: value)) ?? String(value)
}

func usageTimestamp(_ value: String) -> String {
    let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let date = f.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    guard let date else { return value }
    let display = DateFormatter(); display.locale = Locale(identifier: "zh_CN"); display.dateFormat = "MM-dd HH:mm"
    return display.string(from: date)
}

func usageRefreshFailure(previous: String?, reason: String) -> String {
    (previous.map { $0 + "\n" } ?? "") + "本次刷新失败：" + reason
}
