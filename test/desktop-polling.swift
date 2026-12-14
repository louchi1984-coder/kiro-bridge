import AppKit
import Combine

@main enum PollingTests {
    static func main() throws {
        _ = NSApplication.shared
        let root = URL(fileURLWithPath: CommandLine.arguments[1])
        func wait(_ condition: () -> Bool) {
            let deadline = Date().addingTimeInterval(5)
            while !condition() && Date() < deadline { _ = RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.01)) }
            precondition(condition(), "Timed out waiting for fixture backend")
        }
        func calls() -> [String] { ((try? String(contentsOf: root.appendingPathComponent("calls.txt"), encoding: .utf8)) ?? "").split(separator: "\n").map(String.init) }
        let account: [String: Any] = ["id": "test", "email": "test@example.invalid", "provider": "Google"]
        let state: [String: Any] = ["bridge": "ready", "pid": 1]
        var scenario: [String: Any] = [
            "runtime": ["reply": ["ok": true, "data": state]],
            "status": ["reply": ["ok": true, "data": state]],
            "accounts": ["reply": ["ok": true, "data": ["accounts": [account], "currentAccount": account]]],
            "openClaude": ["reply": ["ok": true, "data": ["message": "opened"]]],
            "accountUsage": ["delay": 200, "reply": ["ok": true, "data": ["accountId": "test", "usage": ["summary": "new usage", "checkedAt": "2026-10-19T00:00:00Z"]]]]
        ]
        func save() throws { try JSONSerialization.data(withJSONObject: scenario).write(to: root.appendingPathComponent("scenario.json")) }
        try save()
        let model = BridgeModel(); model.notice = "ready"
        var busyValues: [Bool] = [], changes = 0
        let busyObserver = model.$busy.sink { busyValues.append($0) }
        let observer = model.objectWillChange.sink { changes += 1 }
        model.perform("status"); wait { !model.refreshing }
        precondition(model.accounts.count == 1 && model.state.pid == 1)
        precondition(!busyValues.contains(true), "Background reads must not set busy")
        changes = 0; model.lastRefresh = .distantPast
        model.perform("status"); model.perform("status"); wait { !model.refreshing }
        precondition(changes == 0, "Unchanged state must not publish updates")
        let count = calls().count; model.perform("runtime")
        precondition(!model.refreshing && calls().count == count, "Activation must be throttled")
        model.lastRefresh = .distantPast; model.perform("runtime"); wait { !model.refreshing }
        precondition(calls().count == count + 1 && calls().last == "runtime" && changes == 0)
        model.lastRefresh = .distantPast; model.refreshIfVisible()
        precondition(!model.refreshing, "No foreground window must mean no polling")
        // A delayed poll must not overwrite a newer user action's result.
        scenario["runtime"] = ["delay": 600, "reply": ["ok": true, "data": state]]
        scenario["status"] = ["reply": ["ok": true, "data": ["bridge": "ready", "pid": 2]]]
        try save(); let before = calls().count
        model.perform("runtime"); wait { calls().count > before }
        model.perform("openClaude"); precondition(model.busy)
        wait { !model.busy }; precondition(model.state.pid == 2)
        wait { !model.refreshing }; precondition(model.state.pid == 2, "Stale poll replaced fresh action state")
        model.usageGood["test"] = "cached usage"; model.usageText["test"] = "cached usage"
        model.refreshUsage(only: ["test"])
        precondition(model.usageText["test"] == "cached usage" && model.usageFetching.contains("test"))
        wait { model.usageFetching.isEmpty }
        precondition(model.usageText["test"]?.hasPrefix("new usage") == true)
        model.usageGood.removeAll(); model.usageText.removeAll(); model.refreshUsage(only: ["test"])
        precondition(model.usageText["test"] == nil, "First query must not add temporary card text")
        wait { model.usageFetching.isEmpty }
        withExtendedLifetime([busyObserver, observer]) {}
        print("Quiet polling passed: no busy flashes, unchanged state, throttle, hidden window, stale response, cached/first usage")
    }
}
