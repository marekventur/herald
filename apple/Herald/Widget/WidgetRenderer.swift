import Charts
import HeraldCore
import SwiftUI
import UIKit
import WidgetKit

// Draws a resolved widget tree (docs/widgets.md) with SwiftUI. The tree was checked on the agent's side
// (packages/client/widget.mjs), so this draws what it gets.

enum WidgetStyle {
    /// A colour: "#RRGGBB", {light, dark} or a role.
    static func color(_ v: JSONValue?) -> Color? {
        switch v {
        case .string(let s)?:
            if let c = hex(s) { return c }
            return role(s)
        case .object(let o)?:
            guard let l = o["light"]?.string.flatMap(uiHex), let d = o["dark"]?.string.flatMap(uiHex) else { return nil }
            return Color(UIColor { $0.userInterfaceStyle == .dark ? d : l })
        default:
            return nil
        }
    }

    static func role(_ name: String) -> Color? {
        switch name {
        case "primary": .primary
        case "secondary": .secondary
        case "tertiary": Color(UIColor.tertiaryLabel)
        case "accent": .accentColor
        case "background": Color(UIColor.systemBackground)
        case "red": .red
        case "orange": .orange
        case "yellow": .yellow
        case "green": .green
        case "teal": .teal
        case "blue": .blue
        case "purple": .purple
        case "pink": .pink
        case "gray": .gray
        default: nil
        }
    }

    static func hex(_ s: String) -> Color? { uiHex(s).map(Color.init(uiColor:)) }

    static func uiHex(_ s: String) -> UIColor? {
        guard s.count == 7, s.hasPrefix("#"), let n = UInt32(s.dropFirst(), radix: 16) else { return nil }
        return UIColor(red: CGFloat((n >> 16) & 255) / 255, green: CGFloat((n >> 8) & 255) / 255, blue: CGFloat(n & 255) / 255, alpha: 1)
    }

    /// The format's icon names, drawn with SF Symbols here (another platform draws them its own way).
    static let icons: [String: String] = [
        "check": "checkmark", "x": "xmark", "plus": "plus", "minus": "minus", "star": "star.fill", "heart": "heart.fill",
        "bell": "bell.fill", "calendar": "calendar", "clock": "clock", "timer": "timer", "money": "banknote",
        "pound": "sterlingsign", "dollar": "dollarsign", "euro": "eurosign", "cart": "cart.fill", "bag": "bag.fill",
        "gift": "gift.fill", "user": "person.fill", "users": "person.2.fill", "mail": "envelope.fill",
        "chat": "bubble.left.fill", "phone": "phone.fill", "warning": "exclamationmark.triangle.fill",
        "info": "info.circle.fill", "question": "questionmark.circle.fill", "arrow-up": "arrow.up",
        "arrow-down": "arrow.down", "arrow-right": "arrow.right", "trend-up": "chart.line.uptrend.xyaxis",
        "trend-down": "chart.line.downtrend.xyaxis", "sun": "sun.max.fill", "cloud": "cloud.fill",
        "rain": "cloud.rain.fill", "snow": "snowflake", "moon": "moon.fill", "bolt": "bolt.fill", "flame": "flame.fill",
        "drop": "drop.fill", "leaf": "leaf.fill", "home": "house.fill", "car": "car.fill", "bus": "bus.fill",
        "train": "tram.fill", "plane": "airplane", "bike": "bicycle", "walk": "figure.walk", "pin": "mappin",
        "globe": "globe", "flag": "flag.fill", "trophy": "trophy.fill", "chart": "chart.bar.fill", "server": "server.rack",
        "database": "cylinder.split.1x2.fill", "code": "chevron.left.forwardslash.chevron.right", "shield": "shield.fill",
        "lock": "lock.fill", "key": "key.fill", "camera": "camera.fill", "music": "music.note", "book": "book.fill",
        "doc": "doc.fill", "link": "link", "wifi": "wifi", "battery": "battery.75percent", "ring": "circle.circle",
        "cake": "birthday.cake.fill", "party": "party.popper.fill",
    ]

    static func weight(_ v: JSONValue?) -> Font.Weight {
        switch v?.string {
        case "medium": .medium
        case "semibold": .semibold
        case "bold": .bold
        default: .regular
        }
    }

    static func textAlignment(_ v: JSONValue?) -> TextAlignment {
        switch v?.string {
        case "center": .center
        case "end": .trailing
        default: .leading
        }
    }

    static func frameAlignment(_ v: JSONValue?) -> Alignment {
        switch v?.string {
        case "center": .center
        case "end": .trailing
        default: .leading
        }
    }
}

/// One node and its children.
struct WidgetNodeView: View {
    let node: JSONValue
    let sizeClass: WidgetSizeClass
    var isRoot = false

    private func num(_ k: String) -> Double? { node[k]?.number }
    private func len(_ k: String) -> CGFloat? { node[k]?.number.map { CGFloat($0) } }

    var body: some View {
        decorated(inner)
    }

    @ViewBuilder
    private var inner: some View {
        switch WidgetTree.type(of: node) {
        case .stack?: stack
        case .text?: text(node["text"]?.string ?? "")
        case .timer?: timer
        case .icon?:
            Image(systemName: WidgetStyle.icons[node["icon"]?.string ?? ""] ?? "circle")
                .font(.system(size: num("size") ?? 17))
                .foregroundStyle(WidgetStyle.color(node["color"]) ?? .primary)
        case .spacer?:
            Spacer(minLength: num("spacer") ?? 0)
        case .divider?:
            Divider().overlay(WidgetStyle.color(node["color"]))
        case .shape?: shape
        case .path?: path
        case .progress?: progress
        case .chart?: chart
        case .dots?: dots
        case .list?: list
        case nil: EmptyView()
        }
    }

    // MARK: common properties

    private func decorated(_ v: some View) -> some View {
        let p = node["padding"]
        let ph = p?.number ?? p?["h"]?.number ?? 0
        let pv = p?.number ?? p?["v"]?.number ?? 0
        let fill = node["fill"]?.string
        let isShape = [.shape, .path].contains(WidgetTree.type(of: node))
        let fillW = isRoot || (!isShape && (fill == "width" || fill == "both"))
        let fillH = isRoot || (!isShape && (fill == "height" || fill == "both"))
        let align: Alignment = isRoot ? .topLeading : .center
        return v
            .padding(.horizontal, ph)
            .padding(.vertical, pv)
            .frame(width: len("width"), height: len("height"))
            .frame(maxWidth: fillW ? .infinity : nil, maxHeight: fillH ? .infinity : nil, alignment: align)
            // The root's background is the widget's container background (see StatusWidgetView).
            .background {
                if !isRoot, let color = WidgetStyle.color(node["background"]) {
                    RoundedRectangle(cornerRadius: num("radius") ?? 0).fill(color)
                }
            }
            .opacity(num("opacity") ?? 1)
            .modifier(HiddenWhileLocked(on: node["privacy"]?.bool == true))
            .modifier(OpenLink(url: node["open"]?.string.flatMap(URL.init(string:)), enabled: sizeClass != .small))
    }

    // MARK: nodes

    @ViewBuilder
    private var stack: some View {
        let children = node["children"]?.array ?? []
        let spacing = num("spacing") ?? 6
        let a = node["align"]?.string ?? "center"
        switch node["stack"]?.string {
        case "h":
            HStack(alignment: a == "start" ? .top : a == "end" ? .bottom : .center, spacing: spacing) {
                ForEach(children.indices, id: \.self) { WidgetNodeView(node: children[$0], sizeClass: sizeClass) }
            }
        case "z":
            ZStack(alignment: zAlignment(a)) {
                ForEach(children.indices, id: \.self) { WidgetNodeView(node: children[$0], sizeClass: sizeClass) }
            }
        default:
            VStack(alignment: a == "start" ? .leading : a == "end" ? .trailing : .center, spacing: spacing) {
                ForEach(children.indices, id: \.self) { WidgetNodeView(node: children[$0], sizeClass: sizeClass) }
            }
        }
    }

    private func zAlignment(_ a: String) -> Alignment {
        switch a {
        case "start": .leading
        case "end": .trailing
        case "top-start": .topLeading
        case "top-end": .topTrailing
        case "bottom-start": .bottomLeading
        case "bottom-end": .bottomTrailing
        default: .center
        }
    }

    private func styled(_ t: Text) -> some View {
        t.font(.system(size: num("size") ?? 15, weight: WidgetStyle.weight(node["weight"])))
            .monospacedDigit()
            .foregroundStyle(WidgetStyle.color(node["color"]) ?? .primary)
            .multilineTextAlignment(WidgetStyle.textAlignment(node["align"]))
    }

    private func text(_ s: String) -> some View {
        styled(Text(verbatim: s))
            .fontDesign(node["mono"]?.bool == true ? .monospaced : .default)
            .lineLimit(Int(num("lines") ?? 1))
            .minimumScaleFactor(num("minScale") ?? 1)
    }

    @ViewBuilder
    private var timer: some View {
        if let date = node["timer"]?.string.flatMap(WidgetTree.timerDate) {
            // The relative wording ("3 hr, 12 min") is the system's, so its length is only estimated by the checker.
            styled(Text(date, style: node["style"]?.string == "relative" ? .relative : .timer)).lineLimit(1).minimumScaleFactor(0.5)
        }
    }

    @ViewBuilder
    private var shape: some View {
        let fill = WidgetStyle.color(node["fill"]) ?? .accentColor
        switch node["shape"]?.string {
        case "circle": Circle().fill(fill)
        case "capsule": Capsule().fill(fill)
        default: RoundedRectangle(cornerRadius: num("radius") ?? 0).fill(fill)
        }
    }

    @ViewBuilder
    private var path: some View {
        if let commands = node["path"]?.string.flatMap(WidgetTree.parsePath) {
            let line = WidgetPathShape(commands: commands)
            if node["stroke"] != nil || node["fill"] == nil {
                line.stroke(WidgetStyle.color(node["stroke"]) ?? .accentColor,
                            style: StrokeStyle(lineWidth: num("lineWidth") ?? 2, lineCap: .round, lineJoin: .round))
            } else {
                line.fill(WidgetStyle.color(node["fill"]) ?? .accentColor)
            }
        }
    }

    @ViewBuilder
    private var progress: some View {
        let value = min(max(num("progress") ?? 0, 0), 1)
        let color = WidgetStyle.color(node["color"]) ?? .accentColor
        let track = WidgetStyle.color(node["track"]) ?? Color.primary.opacity(0.12)
        if node["style"]?.string == "ring" {
            let w = num("lineWidth") ?? 6
            ZStack {
                Circle().stroke(track, lineWidth: w)
                Circle().trim(from: 0, to: value).stroke(color, style: StrokeStyle(lineWidth: w, lineCap: .round)).rotationEffect(.degrees(-90))
            }
            .padding(w / 2)
            .aspectRatio(1, contentMode: .fit)
        } else {
            GeometryReader { g in
                ZStack(alignment: .leading) {
                    Capsule().fill(track)
                    Capsule().fill(color).frame(width: g.size.width * value)
                }
            }
            .frame(height: 6)
        }
    }

    @ViewBuilder
    private var chart: some View {
        let data = (node["data"]?.array ?? []).compactMap(\.number)
        let color = WidgetStyle.color(node["color"]) ?? .accentColor
        Chart {
            ForEach(Array(data.enumerated()), id: \.offset) { i, v in
                switch node["chart"]?.string {
                case "bar":
                    BarMark(x: .value("i", i), y: .value("v", v)).foregroundStyle(color).cornerRadius(2)
                case "area":
                    AreaMark(x: .value("i", i), y: .value("v", v)).foregroundStyle(color.opacity(0.25))
                    LineMark(x: .value("i", i), y: .value("v", v)).foregroundStyle(color)
                default:
                    LineMark(x: .value("i", i), y: .value("v", v)).foregroundStyle(color)
                }
            }
            if let goal = num("goal") {
                RuleMark(y: .value("goal", goal)).foregroundStyle(.secondary).lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
            }
        }
        .chartXAxis(.hidden)
        .chartYAxis(.hidden)
        .chartLegend(.hidden)
    }

    private var dots: some View {
        let values = node["dots"]?.array ?? []
        let columns = max(1, Int(num("columns") ?? 7))
        let rows = (values.count + columns - 1) / columns
        let color = WidgetStyle.color(node["color"]) ?? .accentColor
        return GeometryReader { g in
            let cell = min(g.size.width / Double(columns), g.size.height / Double(max(rows, 1)))
            ForEach(values.indices, id: \.self) { i in
                if let v = values[i].number {
                    Circle()
                        .fill(v == 0 ? Color.primary.opacity(0.12) : color.opacity(0.25 + 0.75 * v))
                        .frame(width: cell * 0.76, height: cell * 0.76)
                        .position(x: (Double(i % columns) + 0.5) * cell, y: (Double(i / columns) + 0.5) * cell)
                }
            }
        }
    }

    /// As many whole rows as fit, in order (the checker counts the same way).
    private var list: some View {
        let rows = node["list"]?.array ?? []
        let rowHeight = num("rowHeight") ?? 24
        let gap = num("spacing") ?? 0
        return GeometryReader { g in
            let fit = max(0, Int((g.size.height + gap) / (rowHeight + gap)))
            VStack(alignment: .leading, spacing: gap) {
                ForEach(Array(rows.prefix(fit).enumerated()), id: \.offset) { _, row in
                    WidgetNodeView(node: row, sizeClass: sizeClass)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .frame(height: rowHeight)
                }
            }
        }
    }
}

/// A path in 0–1 coordinates of its box.
struct WidgetPathShape: Shape {
    let commands: [(String, [Double])]

    func path(in r: CGRect) -> Path {
        func pt(_ x: Double, _ y: Double) -> CGPoint { CGPoint(x: r.minX + x * r.width, y: r.minY + y * r.height) }
        var p = Path()
        for (c, n) in commands {
            switch c {
            case "M": p.move(to: pt(n[0], n[1]))
            case "L": p.addLine(to: pt(n[0], n[1]))
            case "Q": p.addQuadCurve(to: pt(n[2], n[3]), control: pt(n[0], n[1]))
            case "C": p.addCurve(to: pt(n[4], n[5]), control1: pt(n[0], n[1]), control2: pt(n[2], n[3]))
            default: p.closeSubpath()
            }
        }
        return p
    }
}

/// Hidden by iOS while the phone is locked. Set only when on: a part saying "not sensitive" must not undo it for
/// a tree that is private as a whole.
struct HiddenWhileLocked: ViewModifier {
    let on: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        if on { content.privacySensitive() } else { content }
    }
}

/// `open` on a part: a link from wide up (a small widget is tapped as a whole).
private struct OpenLink: ViewModifier {
    let url: URL?
    let enabled: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        if let url, enabled, url.scheme == "https" {
            Link(destination: url) { content }
        } else {
            content
        }
    }
}
