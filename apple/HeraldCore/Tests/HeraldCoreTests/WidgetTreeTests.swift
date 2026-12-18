import Foundation
import Testing
@testable import HeraldCore

/// widget-vectors.json is written by scripts/widget-vectors.mjs from packages/client/widget.mjs, the agent side.
struct WidgetTreeTests {
    struct Vectors: Decodable {
        struct Case: Decodable {
            var tree: JSONValue
            var resolved: [String: JSONValue]
        }
        struct Timer: Decodable {
            var value: String
            var seconds: Double
        }
        struct Path: Decodable {
            struct Command: Decodable {
                var name: String
                var numbers: [Double]
            }
            var value: String
            var commands: [Command]
        }
        var cases: [Case]
        var timers: [Timer]
        var paths: [Path]
    }

    static func vectors() throws -> Vectors {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("widget-vectors.json")
        return try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url))
    }

    @Test func resolvesLikeTheAgentSide() throws {
        let v = try Self.vectors()
        #expect(v.cases.count >= 5)
        for c in v.cases {
            for cls in WidgetSizeClass.allCases {
                let expected = c.resolved[cls.rawValue]!
                let got = WidgetTree.resolve(c.tree, for: cls) ?? .null
                #expect(got == expected, "\(cls.rawValue): \(c.tree)")
            }
        }
    }

    @Test func readsEveryTimerTheAgentSideAccepts() throws {
        let timers = try Self.vectors().timers
        #expect(timers.count >= 5)
        for t in timers { #expect(WidgetTree.timerDate(t.value)?.timeIntervalSince1970 == t.seconds, "\(t.value)") }
    }

    @Test func readsEveryPathTheAgentSideAccepts() throws {
        let paths = try Self.vectors().paths
        #expect(paths.count >= 5)
        for p in paths {
            let got = WidgetTree.parsePath(p.value)
            #expect(got?.map(\.0) == p.commands.map(\.name), "\(p.value)")
            #expect(got?.map(\.1) == p.commands.map(\.numbers), "\(p.value)")
        }
    }

    @Test func sizeClasses() {
        #expect(WidgetSizeClass(width: 170, height: 170) == .small)
        #expect(WidgetSizeClass(width: 364, height: 170) == .wide)
        #expect(WidgetSizeClass(width: 170, height: 382) == .tall)
        #expect(WidgetSizeClass(width: 364, height: 382) == .large)
    }

    @Test func nodeTypes() {
        #expect(WidgetTree.type(of: .object(["text": .string("a"), "size": .number(13)])) == .text)
        #expect(WidgetTree.type(of: .object(["text": .string("a"), "icon": .string("star")])) == nil)
        #expect(WidgetTree.type(of: .string("a")) == nil)
    }

    @Test func paths() {
        let p = WidgetTree.parsePath("M0 1 L0.5 0.2 Q0.6 0.1 1 0 Z")
        #expect(p?.map(\.0) == ["M", "L", "Q", "Z"])
        #expect(p?[1].1 == [0.5, 0.2])
        #expect(WidgetTree.parsePath("L0 0") == nil)
        #expect(WidgetTree.parsePath("M0 0 X1 1") == nil)
    }

    @Test func statusContentDecodes() throws {
        let json = #"{"v":1,"key":"k","mac":"m","kind":"status","title":"Sales","allow_text":false,"private":false,"value":"£148","widget":{"stack":"v","children":[{"text":"£148","size":34}]}}"#
        let c = try JSONDecoder().decode(ItemContent.self, from: Data(json.utf8))
        #expect(c.kind == .status)
        #expect(c.value == "£148")
        #expect(c.widget?["children"]?.array?.first?["size"]?.number == 34)
    }
}
