import Foundation

@main enum UsagePresentationTests {
    static func main() {
        let normal = ParsedUsage("KIRO PRO MAX\n积分：已用 137.8 · 套餐额度 5,000\n重置：2026-11-01T00:00:00.000Z\n查询时间：10-18 19:00")
        precondition(normal.hasBar && normal.used == 137.8 && normal.limit == 5000 && normal.remaining == 4862.2)
        precondition(normal.plan == "KIRO PRO MAX" && normal.checked == "10-18 19:00")
        let empty = ParsedUsage("KIRO PRO+\n积分：已用 2,000 · 套餐额度 2,000\n超额使用：DISABLED")
        precondition(empty.fraction == 1 && empty.remaining == 0 && empty.extras == ["超额使用：DISABLED"])
        let over = ParsedUsage("KIRO PRO\n积分：已用 1200 · 套餐额度 1000")
        precondition(over.fraction == 1 && over.remaining == 0)
        let zero = ParsedUsage("KIRO FREE\n积分：已用 0 · 套餐额度 0\n试用：已用 10 / 50（ACTIVE）")
        precondition(!zero.hasBar && zero.extras.count == 1)
        for line in ["积分：已用 未知 · 套餐额度 5000", "积分：已用 NaN · 套餐额度 5000", "积分：已用 -2 · 套餐额度 5000", "积分：已用 3 · 套餐额度 infinity", "未来服务返回的新格式"] {
            let parsed = ParsedUsage(line)
            precondition(!parsed.hasBar && parsed.extras == [line], "Unknown text must remain visible")
        }
        let cached = "KIRO PRO\n积分：已用 820 · 套餐额度 1,000\n查询时间：10-18 18:00"
        let failed = ParsedUsage(usageRefreshFailure(previous: cached, reason: "连接超时"))
        precondition(failed.used == 820 && failed.failure == "连接超时" && failed.checked == "10-18 18:00")
        let uncached = ParsedUsage(usageRefreshFailure(previous: nil, reason: "HTTP 403"))
        precondition(!uncached.hasBar && uncached.extras == ["本次刷新失败：HTTP 403"])
        precondition(usageTimestamp("not-a-date") == "not-a-date")
        precondition(usageTimestamp("2026-10-18T11:00:00Z") == usageTimestamp("2026-10-18T11:00:00.000Z"))
        precondition(formatCredits(1234.56) == "1,234.56")
        print("Usage presentation: normal, exhausted, overflow, trial, invalid, cached failure, uncached failure, dates and formatting passed")
    }
}
