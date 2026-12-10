import XCTest

final class DiagnosticUITests: XCTestCase {
    // The diagnostic guide promises that cancelling sends nothing and removes the temporary copy.
    func testVoluntaryShareAndCleanup() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.staticTexts["Prêt"].waitForExistence(timeout: 10))
        let export = app.buttons["Exporter le diagnostic"]
        XCTAssertTrue(export.isHittable)
        attachScreenshot("Diagnostic fixture ready", from: app)

        export.tap()
        let shareCaption = app.otherElements["LP.CaptionBar.TopCaption"]
        // LinkPresentation can display the filename without its extension.
        let titles = ["fluux-notification-diagnostic.json", "fluux-notification-diagnostic"]
        let showsFilename = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label IN %@", titles), object: shareCaption)
        XCTAssertEqual(XCTWaiter.wait(for: [showsFilename], timeout: 10), .completed,
                       "Expected the diagnostic filename; share caption reported \(shareCaption.exists ? shareCaption.label : "no caption")")
        attachScreenshot("Native diagnostic share sheet", from: app)

        app.otherElements["PopoverDismissRegion"].tap()
        let status = app.staticTexts["status"]
        let cleanup = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", "Copie supprimée"), object: status)
        XCTAssertEqual(XCTWaiter.wait(for: [cleanup], timeout: 10), .completed,
                       "Expected creation then deletion of the diagnostic copy; fixture reported \(status.exists ? status.label : "no status")")
        XCTAssertFalse(shareCaption.exists, "Cancellation must close the share sheet")
        attachScreenshot("Diagnostic copy removed after cancellation", from: app)
    }

    private func attachScreenshot(_ name: String, from app: XCUIApplication) {
        let capture = XCTAttachment(screenshot: app.screenshot())
        capture.name = name
        capture.lifetime = .keepAlways
        add(capture)
    }
}
