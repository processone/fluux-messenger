import XCTest

/// The native sidebar interrupted-hold regression, driven through UIKit and WKWebView.
final class SidebarTests: XCTestCase {
    enum Kind: String, Codable { case chat, archive, room
        var id: String {
            switch self {
            case .chat: return "emma@fluux.chat"
            case .archive: return "james@fluux.chat"
            case .room: return "design@conference.fluux.chat"
            }
        }
        var label: String { self == .room ? "Rooms" : "Messages" }
    }

    struct State: Decodable {
        let ready, compact, rightThread, menu, archived: Bool
        let overlay: Bool?
        let alternate: [Double]?
        let panes: String
        let viewport: [Double]
        let row, list, header, back, nav, pin, unpin, archive: [Double]?
        let drag: [[Double]]?
        let rows, marker: Int
        let title, rowID: String?
        let top, max: Double?
    }

    struct Trace: Decodable {
        struct Event: Decodable {
            let seq: Int
            let type: String
            let time: Double
            let pos: [Double]?
            let target, hit, pointerType: String?
            let trusted, inRow, prevented, cancelable: Bool?
            let touchId, pointerId: Int?
        }
        let seq: Int
        let now: Double
        let events: [Event]
    }

    struct Reading: Decodable {
        struct Shell: Decodable { let tauri: Bool; let location: String; let nativeOS: String? }
        let shell: Shell
        let states: [String: State]
        let trace: Trace
        func state(_ kind: Kind) throws -> State { try XCTUnwrap(states[kind.rawValue]) }
        func events(since bookmark: Int) -> [Trace.Event] { trace.events.filter { $0.seq > bookmark } }
    }

    private let app = XCUIApplication(bundleIdentifier: "net.processone.fluux.demo")
    private var webView: XCUIElement { app.webViews.firstMatch }
    private let relay = URL(string: "http://127.0.0.1:45895/sidebar/")!
    private lazy var client = URLSession(configuration: .ephemeral)

    func testPortraitChat() throws { try exercise(.portrait, .chat) }
    func testLandscapeChat() throws { try exercise(.landscapeLeft, .chat) }
    func testPortraitRoom() throws { try exercise(.portrait, .room) }
    func testLandscapeRoom() throws { try exercise(.landscapeLeft, .room) }
    func testPortraitArchive() throws { try exercise(.portrait, .archive) }

    private func request(_ route: String) throws -> Data {
        let done = DispatchSemaphore(value: 0)
        let url = try XCTUnwrap(URL(string: route, relativeTo: relay))
        let received = NSMutableData()
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1)
        request.setValue(RelayConfig.authorization, forHTTPHeaderField: "Authorization")
        let task = client.dataTask(with: request) { data, reply, _ in
            if (reply as? HTTPURLResponse)?.statusCode == 200, let data { received.append(data) }
            done.signal()
        }
        task.resume()
        guard done.wait(timeout: .now()+1.3) == .success, received.length > 0 else {
            task.cancel()
            throw URLError(.resourceUnavailable)
        }
        return received as Data
    }

    private func reading(_ path: String = "reading") throws -> Reading {
        try JSONDecoder().decode(Reading.self, from: request(path))
    }

    private func waitFor(_ reason: String, timeout: Double = 8, _ predicate: (Reading) throws -> Bool) throws -> Reading {
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        repeat {
            if let value = try? reading(), try predicate(value) { return value }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.1))
        } while ProcessInfo.processInfo.systemUptime < deadline
        _ = try? request("save/timeout")
        return try XCTUnwrap(nil as Reading?, reason)
    }

    private func snapshot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func coordinate(_ xy: [Double]?, _ state: State) throws -> XCUICoordinate {
        let point = try XCTUnwrap(xy, "No hit-tested point in the live WKWebView")
        XCTAssertEqual(point.count, 2)
        XCTAssertEqual(state.viewport.count, 2)
        return webView.coordinate(withNormalizedOffset: .init(dx: point[0]/state.viewport[0], dy: point[1]/state.viewport[1]))
    }

    private func center(_ kind: Kind) throws -> State {
        _ = try request("center/\(kind.rawValue)")
        var last: [Double]?
        return try waitFor("The intended row must have a stable visible hit point") {
            let state = try $0.state(kind)
            guard state.rowID == kind.id, state.rows == 1, let point = state.row else { return false }
            defer { last = point }
            return point == last
        }.state(kind)
    }

    private func selectList(_ kind: Kind, _ state: State) throws {
        if state.row != nil { return }
        let nav = webView.buttons.matching(NSPredicate(format: "label BEGINSWITH[c] %@", kind.label)).firstMatch
        if nav.exists && nav.isHittable { nav.tap() }
        else { try coordinate(state.nav, state).tap() }
    }

    private func start(_ orientation: UIDeviceOrientation, _ kind: Kind) throws -> State {
        app.terminate()
        _ = try request("reset")
        app.launch()
        XCTAssertTrue(webView.waitForExistence(timeout: 20), "Must run the Tauri WKWebView")
        let first = try waitFor("Demo did not settle in the requested layout", timeout: 22) { value in
            let state = try value.state(kind)
            guard state.ready, state.nav != nil, state.viewport.count == 2 else { return false }
            return orientation.isLandscape
                ? state.viewport[0] > state.viewport[1] && state.compact && state.panes == RelayConfig.landscape
                : state.viewport[0] < state.viewport[1] && state.panes == "one"
        }
        XCTAssertTrue(first.shell.tauri)
        XCTAssertEqual(first.shell.location, "tauri:")
        XCTAssertEqual(first.shell.nativeOS, "ios")
        try selectList(kind, first.state(kind))
        let row = try center(kind)
        if row.panes == "slide", row.overlay != true {
            // With a conversation already open, the list must overlay it rather than dock.
            let alternate = try waitFor("A distinct seeded row is visible") { try $0.state(kind).alternate != nil }.state(kind)
            try coordinate(alternate.alternate, alternate).tap()
            let opened = try waitFor("Open a distinct thread and close the list") { value in
                let state = try value.state(kind)
                return state.title != nil && !state.rightThread && state.row == nil
            }.state(kind)
            try selectList(kind, opened)
            _ = try waitFor("The rail reopened the compact landscape overlay") { try $0.state(kind).overlay == true }
            return try center(kind)
        }
        return row
    }

    private func requireRowStart(_ kind: Kind, _ events: [Trace.Event], at planned: [Double]?) throws -> Trace.Event {
        let first = try XCTUnwrap(events.first { $0.type == "touchstart" }, "No touch start recorded")
        let xy = try XCTUnwrap(first.pos)
        let point = try XCTUnwrap(planned)
        XCTAssertEqual(first.target, kind.id)
        XCTAssertEqual(first.hit, kind.id)
        XCTAssertEqual(first.trusted, true)
        XCTAssertEqual(first.inRow, true)
        XCTAssertLessThanOrEqual(hypot(xy[0]-point[0], xy[1]-point[1]), 12)
        return first
    }

    private func exercise(_ orientation: UIDeviceOrientation, _ kind: Kind) throws {
        continueAfterFailure = false
        let label = (orientation.isLandscape ? "landscape-" : "portrait-") + kind.rawValue
        let previous = XCUIDevice.shared.orientation
        XCUIDevice.shared.orientation = orientation
        defer {
            _ = try? request("save/\(label)-final")
            app.terminate()
            if previous.isPortrait || previous.isLandscape { XCUIDevice.shared.orientation = previous }
        }
        var before = try start(orientation, kind)
        if kind == .archive {
            let menu = try hold(kind, before, stage: "\(label)-setup")
            try coordinate(menu.archive, menu).tap()
            let toggle = webView.switches["Show archived conversations"]
            XCTAssertTrue(toggle.waitForExistence(timeout: 5))
            toggle.tap()
            _ = try waitFor("The Archive list is active") { try $0.state(kind).archived }
            before = try center(kind)
            XCTAssertTrue(before.archived)
        }
        XCTAssertFalse(before.rightThread, "A selected target would hide the navigation regression")
        if orientation.isLandscape && RelayConfig.landscape == "slide" {
            XCTAssertEqual(before.overlay, true, "The compact landscape backdrop must be visible before touching the row")
        }
        let from = try XCTUnwrap(before.row)
        let bounds = try XCTUnwrap(before.list)
        let direction = bounds[2]-from[0] >= 54 ? 1.0 : -1.0
        let to = [from[0]+direction*43, from[1]]
        XCTAssertGreaterThan(to[0], bounds[0]+10)
        XCTAssertLessThan(to[0], bounds[2]-10)
        let bookmark = try reading("save/\(label)-before-move").trace.seq
        try coordinate(from, before).press(forDuration: 0.13, thenDragTo: coordinate(to, before), withVelocity: .fast, thenHoldForDuration: 0.72)
        _ = try waitFor("A settled WebKit sample after the interrupted hold") { value in
            let end = value.events(since: bookmark).first { $0.type == "touchend" }
            return end.map { value.trace.now - $0.time >= 250 } ?? false
        }
        // Save before asserting: XCTAssert can stop the test before teardown runs.
        let moved = try reading("save/\(label)-move")
        snapshot("\(label)-moved-release")
        let events = moved.events(since: bookmark)
        let touch = try requireRowStart(kind, events, at: from)
        let id = try XCTUnwrap(touch.touchId)
        let start = try XCTUnwrap(touch.pos)
        XCTAssertTrue(events.contains { event in
            guard event.type == "touchmove", event.trusted == true, event.touchId == id, let p = event.pos else { return false }
            return event.time-touch.time < 450 && hypot(p[0]-start[0], p[1]-start[1]) >= 12
        }, "Require a real interruption before the hold timer can fire")
        XCTAssertTrue(events.contains { $0.type == "touchend" && $0.trusted == true && $0.touchId == id && $0.time-touch.time >= 650 })
        let after = try moved.state(kind)
        XCTAssertFalse(after.rightThread, "Interrupted hold opened the touched row")
        XCTAssertEqual(after.title, before.title, "Interrupted hold changed selection")
        XCTAssertNotNil(after.row, "Interrupted hold closed the sidebar")
        XCTAssertEqual(after.overlay, before.overlay)
        XCTAssertFalse(after.menu)
        XCTAssertEqual(after.marker, before.marker)
        XCTAssertFalse(events.contains { $0.type == "menu-open" || ($0.type == "click" && $0.trusted == true && $0.target == kind.id) })
        XCTAssertTrue(events.contains { $0.type == "release-default" && $0.touchId == id && $0.prevented == true })

        try driftTap(kind, after, direction: direction, stage: label)
        if kind != .archive {
            let fresh = try self.start(orientation, kind)
            let menu = try hold(kind, fresh, stage: label)
            try coordinate(menu.pin, menu).tap()
            let pinned = try waitFor("A separate Pin tap updates just the row") { value in
                let state = try value.state(kind)
                return !state.menu && state.marker == 1
            }.state(kind)
            _ = try request("save/\(label)-pin")
            XCTAssertEqual(pinned.title, fresh.title)
            let marked = try center(kind)
            try coordinate(marked.row, marked).press(forDuration: 0.88)
            let remove = try waitFor("Pinned row exposes Unpin") { try $0.state(kind).unpin != nil }.state(kind)
            try coordinate(remove.unpin, remove).tap()
            _ = try waitFor("Unpin restores the fixture") { let value = try $0.state(kind); return !value.menu && value.marker == 0 }
            try scroll(kind, stage: label)
        }
    }

    private func driftTap(_ kind: Kind, _ state: State, direction: Double, stage: String) throws {
        let start = try XCTUnwrap(state.row)
        let end = [start[0]+direction*6, start[1]]
        let bookmark = try reading().trace.seq
        try coordinate(start, state).press(forDuration: 0.04, thenDragTo: coordinate(end, state), withVelocity: .fast, thenHoldForDuration: 0.03)
        _ = try waitFor("Next intentional tap with slight drift opens the named thread") { try $0.state(kind).rightThread }
        let result = try reading("save/\(stage)-drift-tap")
        let events = result.events(since: bookmark)
        let touch = try requireRowStart(kind, events, at: start)
        let point = try XCTUnwrap(touch.pos)
        let released = try XCTUnwrap(events.first { $0.type == "touchend" && $0.trusted == true && $0.touchId == touch.touchId }?.pos)
        let distance = hypot(released[0]-point[0], released[1]-point[1])
        XCTAssertGreaterThan(distance, 0, "Require actual drift, not a stationary tap")
        XCTAssertLessThan(distance, 12)
        let open = try result.state(kind)
        XCTAssertNotNil(open.header)
        if state.overlay == true || state.panes == "one" {
            XCTAssertNil(open.row, "Choosing the row closes the compact overlay or portrait sidebar")
            XCTAssertNotEqual(open.overlay, true)
        } else {
            XCTAssertNotNil(open.row, "Choosing the row leaves the two-pane sidebar visible")
        }
        snapshot("\(stage)-intentional-tap")
    }

    private func hold(_ kind: Kind, _ before: State, stage: String) throws -> State {
        let bookmark = try reading().trace.seq
        try coordinate(before.row, before).press(forDuration: 0.88)
        _ = try waitFor("A stationary hold opens the row menu") { try $0.state(kind).menu }
        let result = try reading("save/\(stage)-hold")
        let events = result.events(since: bookmark)
        let start = try requireRowStart(kind, events, at: before.row)
        XCTAssertTrue(events.contains { $0.type == "menu-open" && $0.time >= start.time + 430 })
        let menu = try result.state(kind)
        XCTAssertEqual(menu.title, before.title)
        XCTAssertEqual(menu.marker, before.marker, "Release of the opening hold must not pin")
        return menu
    }

    private func scroll(_ kind: Kind, stage: String) throws {
        _ = try request("fill/\(kind.rawValue)")
        _ = try waitFor("Scrollable demo rows") { (try $0.state(kind).max ?? 0) >= 70 }
        let centered = try center(kind)
        let drag = try XCTUnwrap(centered.drag, "A vertical scroll path should start inside the row")
        let bookmark = try reading().trace.seq
        try coordinate(drag[0], centered).press(forDuration: 0.04, thenDragTo: coordinate(drag[1], centered), withVelocity: .fast, thenHoldForDuration: 0.08)
        _ = try waitFor("Native scroll moves the list and ends the tracked touch") { value in
            let events = value.events(since: bookmark)
            guard let id = events.first(where: { $0.type == "touchstart" && $0.trusted == true && $0.target == kind.id })?.touchId else { return false }
            let ended = events.contains { ($0.type == "release-default" || $0.type == "cancel-default") && $0.touchId == id }
            let offset = try value.state(kind).top ?? 0
            return ended && abs(offset - (centered.top ?? 0)) > 8
        }
        let moved = try reading("save/\(stage)-scroll")
        let events = moved.events(since: bookmark)
        let start = try requireRowStart(kind, events, at: drag[0])
        let id = try XCTUnwrap(start.touchId)
        let terminal = try XCTUnwrap(events.first {
            ["touchend", "touchcancel"].contains($0.type) && $0.trusted == true && $0.target == kind.id && $0.touchId == id
        })
        if terminal.type == "touchend" {
            let pointer = try XCTUnwrap(events.first { $0.type == "pointerdown" && $0.target == kind.id && $0.trusted == true }?.pointerId)
            XCTAssertTrue(events.contains { $0.type == "pointercancel" && $0.pointerId == pointer && $0.target == kind.id && $0.trusted == true })
            XCTAssertEqual(terminal.cancelable, false, "Native scrolling owns this release")
        }
        let terminalDefault = try XCTUnwrap(events.first {
            $0.type == (terminal.type == "touchend" ? "release-default" : "cancel-default") && $0.touchId == id && $0.trusted == true
        })
        XCTAssertEqual(terminalDefault.prevented, false)
        let after = try moved.state(kind)
        XCTAssertFalse(after.menu)
        XCTAssertEqual(after.title, centered.title)
        let target = try center(kind)
        try coordinate(target.row, target).tap()
        _ = try waitFor("A fresh tap after scrolling still opens the row") { try $0.state(kind).rightThread }
        _ = try request("save/\(stage)-after-scroll-tap")
    }
}
