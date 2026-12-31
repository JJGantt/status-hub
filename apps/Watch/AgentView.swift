import SwiftUI

/// One thing a session or an agent did, in the colours of `Ink`: what it says between calls grey, a tool call
/// violet and cut to two lines, its reply white.
struct StepRow: View {
    let event: SessionEvent

    var body: some View {
        switch event.kind {
        case "text":
            Markdown(text: event.text, size: 12)
                .foregroundColor(Ink.thought)
        case "tool":
            Text(event.text)
                .font(.system(size: 10, design: .monospaced))
                .foregroundColor(Ink.tool)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
        default:
            Markdown(text: event.text)
                .foregroundColor(.white)
        }
    }
}

/// **An agent a session started**, as a row of its conversation: its name, how long, and while it runs the last
/// thing it did. A tap opens it as a page of its own; the phone opens it in place, which a watch has no room for.
struct AgentRow: View {
    let agent: SessionAgent
    @EnvironmentObject private var sessions: Sessions

    var body: some View {
        Button { sessions.path.append(AgentPath.of(agent.id)) } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(agent.label)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundColor(agent.running ? Color(hex: "#d5efec") : Color(hex: "#9aa5b3"))
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    TimelineView(.everyMinute) { t in
                        Text((agent.state == "stopped" ? "stopped · " : "") + agent.span(t.date))
                            .font(.system(size: 10))
                            .foregroundColor(Color(hex: "#7d8896"))
                    }
                }
                if agent.running, let last = agent.last {
                    Text(last.text)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundColor(Color(hex: "#4fa79f"))
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 8).fill(Color(hex: agent.running ? "#071413" : "#0b0e12")))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color(hex: agent.running ? "#1d4a47" : "#222a33"), lineWidth: 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// **What an agent said and did**, live: opened from its row, closed by its name or a swipe right, like the
/// session under it. Read from the hub on each step its session's stream announces, never on a timer. What is
/// spoken here goes to the session (`Sessions.openKey`): an agent takes no messages.
struct AgentView: View {
    let id: String
    /// The conversation it belongs to.
    let key: String
    @EnvironmentObject private var sessions: Sessions
    @State private var log = ConversationLog()
    @State private var more = false
    @State private var busy = false
    @State private var failed = false
    @State private var atEnd = true
    @State private var landed = false

    /// Few enough to lay out at once on a watch; scrolling to the top reads as many again.
    private static let page = 40

    private struct Page: Decodable { let epoch: String?; let events: [SessionEvent]; let more: Bool? }

    var body: some View {
        let agent = sessions.agent(id)
        let inner = sessions.agents(in: key, under: id)
        ScrollViewReader { proxy in
            PagedScroll(reachedEnd: { atEnd = $0 }) {
                VStack(alignment: .leading, spacing: Landing.itemGap) {
                    if more && landed {
                        Color.clear.frame(height: 1)
                            .onScrollVisibilityChange(threshold: 1) { seen in if seen { Task { await older(proxy) } } }
                    }
                    ForEach(log.events, id: \.seq) { e in
                        Group {
                            if e.kind == "prompt" {
                                Markdown(text: e.text, size: 12).foregroundColor(Color(hex: "#7d8896"))
                            } else if let a = inner.first(where: { !$0.running && $0.call == e.id && e.kind == "tool" }) {
                                AgentRow(agent: a)
                            } else {
                                StepRow(event: e)
                            }
                        }
                        .id("ag\(e.seq)")
                    }
                    ForEach(inner.filter(\.running)) { AgentRow(agent: $0) }
                    if failed {
                        Button("Retry") { Task { await load(proxy) } }.buttonStyle(.bordered).controlSize(.small)
                    } else if busy && log.events.isEmpty {
                        ProgressView().frame(maxWidth: .infinity)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .simultaneousGesture(DragGesture(minimumDistance: 20).onEnded { g in
                let dx = g.translation.width, dy = g.translation.height
                guard dx > 40, dx > 2 * abs(dy), !TableDrag.recently else { return }
                close()
            })
            .task { await load(proxy) }
            // Each step, and its end.
            .onChange(of: agent) { _, _ in Task { await load(proxy) } }
        }
        .navigationBarBackButtonHidden(true)
        .toolbar(.hidden, for: .navigationBar)
        .overlay(alignment: .top) {
            TopStrip {
                Button { close() } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundColor(Color(hex: "#7d8894"))
                        Text(agent?.label ?? "")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundColor(Color(hex: agent?.running == true ? "#4fd1c5" : "#9aa5b3"))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .frame(maxHeight: .infinity)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func close() {
        if sessions.path.last == AgentPath.of(id) { sessions.path.removeLast() }
    }

    private func read(_ query: String) async throws -> Page {
        try await Hub.json("/api/agents/\(Hub.pathComponent(id))/events?limit=\(Self.page)\(query)")
    }

    private func merge(_ events: [SessionEvent]) {
        var by = [Int: SessionEvent]()
        for e in log.events + events { by[e.seq] = e }
        log.events = by.values.sorted { $0.seq < $1.seq }
    }

    /// Up to the hub's end. Steps announced during a read are asked for when it is back.
    private func load(_ proxy: ScrollViewProxy) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        failed = false
        do {
            repeat {
                var p = try await read(log.last > 0 ? "&since=\(log.last)" : "")
                if log.last > 0, p.epoch != log.epoch { log = ConversationLog(); p = try await read("") }
                if let m = p.more { more = m }
                log.epoch = p.epoch
                let follow = atEnd || !landed
                merge(p.events)
                if p.events.isEmpty { break }
                if follow { await Task.yield(); proxy.scrollTo(PagedScroll<EmptyView>.endId, anchor: .bottom) }
                landed = true
            } while (sessions.agent(id)?.seq ?? 0) > log.last
        } catch { failed = true }   // `Hub.json` has reported it
    }

    /// The steps before the first one held, arriving above the one that was at the top.
    private func older(_ proxy: ScrollViewProxy) async {
        guard more, !busy, let first = log.events.first?.seq else { return }
        busy = true
        defer { busy = false }
        guard let p = try? await read("&before=\(first)") else { return }
        more = p.more ?? false
        merge(p.events)
        await Task.yield()
        proxy.scrollTo("ag\(first)", anchor: .top)
    }
}
