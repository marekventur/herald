import Foundation

// Status widgets (docs/widgets.md): an agent sends a finished tree of nodes; the phone resolves it for the
// widget's size class and draws it. Resolving here must match packages/client/widget.mjs, the agent side
// (checked against widget-vectors.json); drawing is the app's.

/// Any JSON value: the widget tree is open-ended, so it's kept as JSON and read node by node.
public enum JSONValue: Codable, Equatable, Hashable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    public var string: String? { if case .string(let s) = self { return s }; return nil }
    public var number: Double? { if case .number(let n) = self { return n }; return nil }
    public var bool: Bool? { if case .bool(let b) = self { return b }; return nil }
    public var array: [JSONValue]? { if case .array(let a) = self { return a }; return nil }
    public var object: [String: JSONValue]? { if case .object(let o) = self { return o }; return nil }
    public subscript(key: String) -> JSONValue? { object?[key] }
}

/// The widget's size class: small; wide (250 pt wide or more); tall (280 pt high or more); large (both).
public enum WidgetSizeClass: String, CaseIterable, Sendable {
    case small, wide, tall, large

    /// The gates that apply, in the order they override.
    var gates: [String] {
        switch self {
        case .small: []
        case .wide: ["wide"]
        case .tall: ["tall"]
        case .large: ["wide", "tall", "large"]
        }
    }

    /// The class for a widget of this size (points, the whole widget).
    public init(width: Double, height: Double) {
        switch (width >= 250, height >= 280) {
        case (true, true): self = .large
        case (true, false): self = .wide
        case (false, true): self = .tall
        case (false, false): self = .small
        }
    }
}

/// The node types, in docs/widgets.md order. A node is an object with exactly one of these keys.
public enum WidgetNodeType: String, CaseIterable, Sendable {
    case stack, text, timer, icon, spacer, divider, shape, path, progress, chart, dots, list
}

public enum WidgetTree {
    /// The tree as class `cls` sees it: wide:/tall:/large: properties applied over the base ones, and nodes whose
    /// `show` leaves this class out removed (nil if that's the root).
    public static func resolve(_ node: JSONValue, for cls: WidgetSizeClass) -> JSONValue? {
        guard case .object(let o) = node else { return node }
        var out = o.filter { !$0.key.contains(":") }
        for gate in cls.gates {
            for (k, v) in o {
                guard let i = k.firstIndex(of: ":"), k[..<i] == gate else { continue }
                out[String(k[k.index(after: i)...])] = v
            }
        }
        if let show = out["show"] {
            let classes = show.array?.compactMap(\.string) ?? [show.string].compactMap { $0 }
            guard classes.contains(cls.rawValue) else { return nil }
            out["show"] = nil
        }
        for key in ["children", "list"] {
            if case .array(let kids)? = out[key] {
                out[key] = .array(kids.compactMap { resolve($0, for: cls) })
            }
        }
        return .object(out)
    }

    /// The node's type, if it has exactly one type key.
    public static func type(of node: JSONValue) -> WidgetNodeType? {
        guard let o = node.object else { return nil }
        let types = WidgetNodeType.allCases.filter { o[$0.rawValue] != nil }
        return types.count == 1 ? types[0] : nil
    }

    /// A timer's time: ISO-8601 with a zone, with or without fractions of a second (dropped). Reads every value
    /// the checker lets through (widget-vectors.json).
    public static func timerDate(_ s: String) -> Date? {
        ISO8601DateFormatter().date(from: s.replacingOccurrences(of: #"\.\d+"#, with: "", options: .regularExpression))
    }

    /// Path data ("M0 1 L0.5 0.2 Z") as commands with 0–1 coordinates, or nil if it isn't valid. Reads every path
    /// the checker lets through, compact ones (".5.5", "1-1") too (widget-vectors.json).
    public static func parsePath(_ d: String) -> [(String, [Double])]? {
        let arity: [Character: Int] = ["M": 2, "L": 2, "Q": 4, "C": 6, "Z": 0]
        var tokens: [String] = []
        var number = ""
        func flush() { if !number.isEmpty { tokens.append(number); number = "" } }
        for ch in d.uppercased() {
            if arity[ch] != nil { flush(); tokens.append(String(ch)) }
            else if ch == "," || ch.isWhitespace { flush() }
            else if ch == "-" && !number.isEmpty && number.last != "E" { flush(); number.append(ch) }
            // A number has one point, before any exponent: another one starts the next number.
            else if ch == "." && (number.contains(".") || number.contains("E")) { flush(); number.append(ch) }
            else if ch.isNumber || ch == "." || ch == "-" || ch == "E" { number.append(ch) }
            else { return nil }
        }
        flush()
        var out: [(String, [Double])] = []
        var i = 0
        while i < tokens.count {
            let cmd = tokens[i]
            guard cmd.count == 1, let n = arity[Character(cmd)] else { return nil }
            i += 1
            guard i + n <= tokens.count else { return nil }
            let nums = tokens[i ..< i + n].compactMap(Double.init)
            guard nums.count == n, nums.allSatisfy({ $0 >= -0.5 && $0 <= 1.5 }) else { return nil }
            out.append((cmd, nums))
            i += n
        }
        guard let first = out.first, first.0 == "M", out.count <= 200 else { return nil }
        return out
    }
}
