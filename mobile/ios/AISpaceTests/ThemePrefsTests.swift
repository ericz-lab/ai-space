import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// The appearance file in the panel's format (src/web/theme.ts): colors, strict import, export.
struct ThemePrefsTests {
    static let presets = ["aurora", "window", "contour", "ribbons"]

    @Test func parsesAndFormatsColorsAsThePanel() {
        #expect(ThemeColor.parse("#abc") == ThemeRGBA(r: 0xAA, g: 0xBB, b: 0xCC, a: 1))
        #expect(ThemeColor.parse("#11223380")?.a == 0.502)
        #expect(ThemeColor.parse(" rgba(1, 2, 3, 0.5) ") == ThemeRGBA(r: 1, g: 2, b: 3, a: 0.5))
        #expect(ThemeColor.parse("rgb(256, 0, 0)") == nil)
        #expect(ThemeColor.parse("red") == nil)
        #expect(ThemeColor.parse(12) == nil)
        #expect(ThemeColor.format(ThemeRGBA(r: 53, g: 96, b: 216, a: 1)) == "#3560d8")
        #expect(ThemeColor.format(ThemeRGBA(r: 1, g: 2, b: 3, a: 0.5)) == "rgba(1, 2, 3, 0.5)")
        #expect(ThemeColor.parse("#3560D8")?.hex == 0x3560D8)
    }

    @Test func exportsWhatThePanelExportsAndReadsItBack() throws {
        var p = ThemePrefs(mode: "dark", presetId: "window")
        p.light.set("accent", .color("#ff0000"))
        p.light.set("radius", .number(12))
        p.dark.set("glow", .bool(false))
        p.dark.set("surfaceAlpha", .number(0.5))
        let text = ThemeFile.export(p)
        #expect(text == """
        {
          "format": "ai-space-panel-theme",
          "version": 1,
          "mode": "dark",
          "presetId": "window",
          "overrides": {
            "light": {
              "accent": "#ff0000",
              "radius": 12
            },
            "dark": {
              "glow": false,
              "surfaceAlpha": 0.5
            }
          }
        }
        """)
        let back = try ThemeFile.import(Data(text.utf8), presets: Self.presets).get()
        #expect(back == p)
        let empty = ThemeFile.export(ThemePrefs(mode: "system", presetId: "aurora"))
        #expect(empty.contains(#""light": {},"#))
    }

    @Test func importNormalisesColorsAndAcceptsAWebFile() throws {
        let web = ##"{"format":"ai-space-panel-theme","version":1,"mode":"system","presetId":"contour","overrides":{"light":{"accent":"#ABC","background":"rgba(10, 20, 30, 1)"},"dark":{}}}"##
        let p = try ThemeFile.import(Data(web.utf8), presets: Self.presets).get()
        #expect(p.light.values["accent"] == .color("#aabbcc"))
        #expect(p.light.values["background"] == .color("#0a141e"))
        #expect(p.presetId == "contour" && p.dark.isEmpty)
    }

    @Test func importRefusesTheWholeFileOnAnyProblem() {
        func issues(_ s: String) -> [ThemeIssue.Code] {
            if case .failure(let e) = ThemeFile.import(Data(s.utf8), presets: Self.presets) { return e.issues.map(\.code) }
            return []
        }
        #expect(issues("{") == [.notJson])
        #expect(issues(#"{"format":"x","version":1}"#) == [.wrongFormat])
        #expect(issues(#"{"format":"ai-space-panel-theme","version":2}"#) == [.version])
        #expect(issues(#"{"format":"ai-space-panel-theme","version":1,"mode":"dim","presetId":"nope","extra":1}"#) == [.unknownField, .notMode, .unknownPreset])
        #expect(issues(#"{"format":"ai-space-panel-theme","version":1,"overrides":{"light":{"radius":40,"glow":1,"accent":"blue","shine":1},"sepia":{}}}"#)
                == [.notColor, .notNumber, .notBoolean, .unknownField, .unknownField])
        #expect(issues(#"{"format":"ai-space-panel-theme","version":1,"overrides":{"dark":{"surfaceAlpha":2}}}"#) == [.notNumber])
        let big = #"{"format":"ai-space-panel-theme","version":1,"x":""# + String(repeating: "a", count: 17000) + #""}"#
        #expect(issues(big) == [.tooLarge])
        if case .failure(let e) = ThemeFile.import(Data(#"{"format":"ai-space-panel-theme","version":1,"overrides":{"light":{"radius":40}}}"#.utf8), presets: Self.presets) {
            #expect(e.text == "overrides.light.radius: not a number from 0 to 28")
        }
    }

    @Test func storedOverridesComeBack() {
        var p = ThemePrefs(mode: "light", presetId: "ribbons")
        p.dark.set("accent", .color("#123456"))
        let back = ThemeFile.restore(ThemeFile.store(p), mode: "system", presetId: "")
        #expect(back.dark == p.dark && back.light.isEmpty)
        #expect(ThemeFile.restore(nil, mode: "system", presetId: "").hasOverrides == false)
        #expect(ThemeFile.restore(Data("junk".utf8), mode: "system", presetId: "").hasOverrides == false)
    }
}

/// General › Removed widgets: the ids `/api/widgets` leaves out of its list.
struct HiddenWidgetsTests {
    @Test func readsTheRemovedWidgets() throws {
        let widgets = Fixture.widgets.replacingOccurrences(of: #""hidden":[]"#, with: #""hidden":["todo/week","notes/pinned"]"#)
        #expect(try Catalogue.decode(Fixture.payload(widgets: widgets)).hiddenWidgets == ["todo/week", "notes/pinned"])
        #expect(Fixture.catalogue.hiddenWidgets.isEmpty)
    }
}
