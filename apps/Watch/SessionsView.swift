import SwiftUI

/// The page left of home: one row per conversation the hub knows, running first, then parked, most
/// recently active first within each. A tap opens one.
///
/// A row carries the same marks as the phone's list (`cards/sessions.js`, `phone-home.css`), because they
/// answer different questions and are read together: a PIN beside the name of every session the user
/// pinned (pins head the list); the AMBER edge on the left, a finished reply nobody has opened; the DOT, a
/// session working now (hollow: its turn is over, but a background agent or shell it started is still
/// running); the thin bar on the right, the machine holding it.
/// Under each name is what its machine is doing, live off `/api/session-stream`.
struct SessionsView: View {
    @EnvironmentObject private var sessions: Sessions
    @ObservedObject private var capture = Capture.shared
    /// The row a long press asked about. A long press only offers the hide; choosing it is what hides.
    @State private var asking: SessionRow?

    var body: some View {
        // A ScrollView, not a List: a watchOS List puts every row in a grey rounded slab, and this page
        // is a list of names. Rows are ruled apart the way the food log and the exercises are — the rule
        // does the separating and costs two pixels.
        //
        // A row pushes onto this PAGE's own stack, so the row of pages still swipes with a session open
        // and the session is still there when the user swipes back (`Sessions.path`).
        NavigationStack(path: $sessions.path) {
            list
                .navigationDestination(for: String.self) { key in
                    if let id = AgentPath.id(key) { AgentView(id: id, key: sessions.openKey ?? "") } else { SessionView(key: key) }
                }
        }
    }

    private var list: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(sessions.list.enumerated()), id: \.offset) { i, s in
                    // A tap opens it; a long press offers to hide it. Gestures rather than a NavigationLink,
                    // because a link also fires on the release that ends a long press.
                    row(s)
                        .onTapGesture { sessions.path.append(s.key) }
                        .onLongPressGesture(minimumDuration: 0.5) { asking = s }
                        .overlay(alignment: .top) { if i > 0 { rule } }
                }
                // Which build is on the wrist, so a fix that has not arrived is not taken for one that
                // failed. The TestFlight build number, which testflight.sh stamps into CFBundleVersion.
                Text("Build \(Self.build)")
                    .font(.system(size: 11))
                    .foregroundColor(.gray)
                    .frame(maxWidth: .infinity)
                    .padding(.top, 10)
                Color.clear.frame(height: PageInset.bottom)
            }
            // 8pt, matching every other page: a rule or a name run to the edge has its ends under
            // the display's corner arc at 4.
            .padding(.horizontal, 8)
        }
        .scrollIndicators(.never)
        .confirmationDialog(asking?.name ?? "", isPresented: Binding(
            get: { asking != nil }, set: { if !$0 { asking = nil } })) {
            Button("Hide", role: .destructive) {
                if let s = asking { sessions.hide(s.key) }
                asking = nil
            }
            Button("Cancel", role: .cancel) { asking = nil }
        }
        .topOfTheScreen()
        .background(Color.black.ignoresSafeArea())
    }

    private var rule: some View { Rectangle().fill(Color(hex: "#222a33")).frame(height: 1) }

    private static let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "?"

    private func row(_ s: SessionRow) -> some View {
        let unread = s.unread == true
        return HStack(alignment: .top, spacing: 6) {
            // The edge: amber for an answer nobody has opened, as on the phone.
            Rectangle()
                .fill(unread ? Self.amber : Color.clear)
                .frame(width: 2)
            if let n = s.n {
                Text("\(n)")
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .foregroundColor(.gray)
            }
            VStack(alignment: .leading, spacing: 2) {
                if s.incident == true && s.mine != true {
                    // An incident row is the summary of what broke (the hub's `say` for it, as on the
                    // phone's Incidents tab) in place of the name: every incident session is named alike,
                    // so the name says nothing about which one it is. The red ground says "incident".
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        if s.pinned == true {
                            Image(systemName: "pin.fill").font(.system(size: 9)).foregroundColor(.gray)
                        }
                        ((s.ago.map { Text($0 + "  ").foregroundColor(Self.when).font(.system(size: 11)) } ?? Text(""))
                            + Text(snippet(s.say ?? s.name)).foregroundColor(unread ? .white : Self.name))
                            .font(.system(size: 13))
                            .lineLimit(4)
                    }
                } else {
                    HStack(spacing: 4) {
                        if s.pinned == true {
                            Image(systemName: "pin.fill").font(.system(size: 9)).foregroundColor(.gray)
                        }
                        Text(s.mine == true ? s.sum ?? s.name : s.name)
                            .font(.system(size: 14))
                            .foregroundColor(unread ? .white : Self.name)
                            .lineLimit(2)
                    }
                }
                if s.incident != true || s.mine == true, let say = s.say, !say.isEmpty {
                    // Led by how long ago it last spoke or was spoken to, as on the phone's list.
                    ((s.ago.map { Text($0 + "  ").foregroundColor(Self.when) } ?? Text(""))
                        + Text(snippet(say)).foregroundColor(.gray))
                        .font(.system(size: 11))
                        .lineLimit(2)
                }
                if let ask = s.prompt {
                    // Stopped on a permission dialog: the call it wants, in the asking pink. The page
                    // has the buttons.
                    Text(ask.desc ?? ask.line)
                        .font(.system(size: 9, design: .monospaced))
                        .foregroundColor(SessionView.askInk)
                        .lineLimit(1)
                        .frame(height: 11, alignment: .leading)
                } else {
                    step(s, unread: unread)
                }
            }
            Spacer(minLength: 0)
            VStack(alignment: .trailing, spacing: 4) {
                if s.working == true {
                    Circle().fill(Color.green).frame(width: 7, height: 7).padding(.top, 4)
                } else if s.inBackground {
                    // A background agent or shell still running after the turn: the same dot, hollow.
                    Circle().stroke(Color.green, lineWidth: 1.5).frame(width: 7, height: 7).padding(.top, 4)
                }
                Spacer(minLength: 0)
                // A recording running in THIS session, while the user is somewhere else in the app: the one
                // thing about a session the user needs to find again in a hurry.
                if capture.owner == .session(s.key) {
                    RoundedRectangle(cornerRadius: 2).fill(Color.red).frame(width: 9, height: 9)
                }
            }
            // The machine holding it: the mirror of the unread edge, on the right.
            Rectangle()
                .fill(s.machine_color.map { Color(hex: $0).opacity(0.85) } ?? Color.clear)
                .frame(width: 2)
        }
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        // An incident run: a dark red ground and no outline, as on the phone — an outline on alternating
        // rows puts a red rule at every gap. A Codex session: a blue outline and ground.
        .background(RoundedRectangle(cornerRadius: 4)
            .fill(s.incident == true ? Self.incidentGround : s.codex == true ? Self.codexGround : Color.clear))
        .overlay(RoundedRectangle(cornerRadius: 4)
            .stroke(s.codex == true && s.incident != true ? SessionView.codexEdge : Color.clear, lineWidth: 1.5))
        .contentShape(Rectangle())
    }

    private static let incidentGround = Color(hex: "#2b1210")
    private static let codexGround = Color(hex: "#0b1730")

    /// What this session's machine is doing, newest step only, in the colours of `Ink`. The line is
    /// always there, however empty — a row
    /// that grows when a tool fires and shrinks when one stops makes the whole list jump every few seconds.
    private func step(_ s: SessionRow, unread: Bool) -> some View {
        // A reply is not a step: the row's own `say` carries it, and a session that has answered shows
        // nothing live under its name.
        let ev = sessions.latest[s.key].flatMap { $0.kind == "reply" ? nil : $0 }
        let ink: Color = switch ev?.kind {
        case "tool": Ink.tool
        case "text": Ink.thought
        case "prompt": Ink.mine
        default: .clear
        }
        return Text(ev?.text ?? " ")
            .font(.system(size: 9, design: ev?.kind == "tool" ? .monospaced : .default))
            .foregroundColor(unread && ev != nil ? Self.unreadStep : ink)
            .lineLimit(1)
            .frame(height: 11, alignment: .leading)
    }

    private static let amber = Color(hex: "#e0a03a")
    private static let when = Color(hex: "#8b96a5")
    private static let name = Color(hex: "#c7cdd6")
    private static let unreadStep = Color(hex: "#e6c88a")
}

/// One conversation: the hub's list of its events — the user's words, the tool calls, what the session says
/// between them, its replies — drawn in order, plus the user's words on their way from this watch. Double tap
/// or a tap anywhere on the glass is the one press
/// (`CommandBorder.press`): it records a follow-up, locked open until the next press sends it; a
/// parked session is resumed with the words. Scrolling is the user's finger or
/// the crown.
struct SessionView: View {
    let key: String
    @EnvironmentObject private var sessions: Sessions

    /// **Following the newest item** — the thread rules home and the phone share (HomeView): the page stays
    /// on whatever is newest — the user's words, a tool call, the reply — until THE USER scrolls, by finger
    /// or crown, at all; then it is the user's, and nothing moves it until the session is opened again or the
    /// user lets go at the very end. The wrist, the app coming back and a reload never move it. Also what
    /// holds the landing while the turns lay out after a jump, since a single jump lands short of the spot.
    @State private var following = true
    /// The very end of the page is on screen.
    @State private var atEnd = false
    /// The user has scrolled since following stopped: only THE USER'S scroll reaching the end hands it back, not the
    /// page merely being at the end when it stopped.
    @State private var hisScroll = false
    /// **The user let go with the end on screen**: while the turn grows, the page keeps its END on screen,
    /// rather than going back up onto `spot`, which mid-turn is the prompt the turn started from. Until the
    /// next landing (`toNewest`) or the user's next scroll.
    @State private var atBottom = false
    /// A jump of the page's own is on its way; the move it makes is not the user's.
    @State private var jumping = false
    /// The page has landed once. Before that, the scroll view moves itself as it lays out (it shifts by
    /// the space under the title as it opens), and none of that is the user's.
    @State private var landed = false
    /// The item the page landed on, re-applied while the turns lay out.
    @State private var spot: String?
    /// Rows with any part on screen, and rows with their top on screen, for the jump chevron (`edgesSeen`).
    @State private var rowSeen: Set<String> = []
    @State private var topSeen: Set<String> = []
    @Environment(\.onScreen) private var onScreen

    @ObservedObject private var speaker = Speaker.shared

    private var events: [SessionEvent] { sessions.logs[key]?.events ?? [] }
    private var incident: Bool { sessions.row(for: key)?.incident == true }
    private var codex: Bool { sessions.row(for: key)?.codex == true }
    /// The permission dialog the session is stopped on, if any (routes/prompts.js).
    private var ask: SessionRow.Ask? { sessions.row(for: key)?.prompt }
    private var handoff: SessionRow.Handoff? { sessions.row(for: key)?.handoff }
    @State private var handoffOpen: String?
    /// The prompt id a button was pressed for, so a second press does not send twice.
    @State private var answering: String?
    /// PINK, as on the phone: amber, red, blue, white and the machine colours already mean something.
    static let askInk = Color(hex: "#ff5fa8")
    static let incidentEdge = Color(hex: "#d9443a")
    static let codexEdge = Color(hex: "#3b82f6")
    /// The name's colour: red for an incident run, blue for a Codex session.
    private var nameInk: Color { incident ? SessionView.incidentEdge : codex ? SessionView.codexEdge : .white }
    private var placeholders: [Placeholder] { sessions.placeholders[key] ?? [] }

    /// Every event in order, ONE PER ID, at the position of its LATEST occurrence — a prompt moves from
    /// where it was queued to where the model read it, and a message held twice is drawn once.
    private var all: [SessionEvent] {
        var seen = Set<String>()
        var out: [SessionEvent] = []
        for e in events.reversed() {
            if !seen.insert(e.id).inserted { continue }
            out.append(e)
        }
        return out.reversed()
    }

    /// **How many turns are laid out**, counted back by the user's prompts: `turnStep` on opening, a step more
    /// each time the user scrolls to the very top. The hub keeps up to ten turns and every tool call in them,
    /// which can be hundreds of rows, and laying all of those out is what made swiping onto the page lag.
    @State private var turns = SessionView.turnStep
    private static let turnStep = 3
    /// The row that was at the top when the user scrolled there for more: the scroll goes back onto it once
    /// the earlier turns have laid out above it.
    @State private var keepAtTop: String?
    /// **The first event laid out when the page stopped following**, by seq. Nothing drops off the top of
    /// the window then: a new prompt would otherwise push the oldest turn out above the screen and
    /// everything on it would shift up by that turn's height. Let go when it follows again.
    @State private var keepFrom: Int?

    /// What is drawn: the last `turns` turns of `all`.
    private var shown: [SessionEvent] { window.events }
    private var window: (events: [SessionEvent], more: Bool) {
        let list = all
        let prompts = list.indices.filter { list[$0].kind == "prompt" }
        guard prompts.count > turns else { return (list, false) }
        var start = prompts[prompts.count - turns]
        if let keepFrom, let i = list.firstIndex(where: { $0.seq >= keepFrom }) { start = min(start, i) }
        return (Array(list[start...]), start > 0)
    }

    var body: some View {
        ScrollViewReader { proxy in
            PagedScroll(reachedEnd: { atEnd = $0 }) {
                content
                status
            }
            // **A tap ANYWHERE is the press**, as on home: on the scroll view rather than its content, so
            // the glass below a short conversation presses too. A scroll, a swipe and the crown are not
            // taps. The name at the top and the speaker glyphs are buttons, so they take their own taps.
            .contentShape(Rectangle())
            .onTapGesture(coordinateSpace: .global) { at in
                CommandBorder.tapped(at)
                CommandBorder.press(chat: Chat.shared, sessions: sessions, how: "tap")
            }
            // **Swiping right closes it.** Sessions is the leftmost page, so the page row has nothing to
            // turn to on a rightward swipe and the drag is free to mean back. Mostly sideways, so a
            // scroll that drifts is not one; simultaneous, so the scroll and the page row keep theirs. Not
            // while a table is being dragged sideways (`TableScroll`), which is the same motion.
            .simultaneousGesture(DragGesture(minimumDistance: 20).onEnded { g in
                let dx = g.translation.width, dy = g.translation.height
                guard dx > 40, dx > 2 * abs(dy), !sessions.path.isEmpty, !TableDrag.recently else { return }
                Hub.log("swipe-close", ["row": key])
                sessions.path.removeLast()
            })
            // **The top of the NEWEST ITEM at the top of the screen**: the user's words the moment they are
            // transcribed, then each tool call as it comes, then the reply — whichever is last, while
            // following. Never an older one: the tool calls and the user's words stay until the reply that
            // replaces them is in hand (`Sessions.sessionFrame`).
            // **The jump chevron**, while the end is off screen and no dialog holds the bottom of the glass.
            // After the tap gesture, so a tap on it does not also record.
            .overlay {
                Color.clear
                    .overlay(alignment: .bottom) {
                        if !atEnd && ask == nil && handoff == nil && !pastNewestTop {
                            JumpChevron { Hub.log("session-jump", ["row": key]); refollow("chevron"); toNewest(proxy) }
                        }
                    }
                    .ignoresSafeArea(.container, edges: .bottom)
            }
            .onChange(of: newest) { _, _ in if following { toNewest(proxy) } }
            // Off screen while following the newest: the earlier turns the user asked for go again, so the
            // next swipe back lays out only the default.
            .onChange(of: onScreen) { _, now in
                if !now && following && turns != Self.turnStep { turns = Self.turnStep }
            }
            // **Any movement the page did not make is the user's.** A drag reports a scroll phase; the crown is
            // not relied on to, so a move with no jump of ours behind it and no change in the content's
            // height (which is the page re-laying out, and can clamp the offset) counts as the user's scroll
            // too. The page's own jumps are never animated, so each is exactly one move to account for.
            .onScrollGeometryChange(for: Scroll.self) { Scroll(y: $0.contentOffset.y, h: $0.contentSize.height) } action: { old, new in
                if new.h != old.h {
                    // **Nothing moves the page while the user is reading**, a re-landing as much as a
                    // landing: held, `spot` is an older item, and a short one resting at the end is pulled
                    // up to the top the moment more arrives under it. Content added below moves nothing.
                    if following {
                        if atBottom { jumping = true; proxy.scrollTo(PagedScroll<EmptyView>.endId, anchor: .bottom) }
                        else { toSpot(proxy) }
                    }
                    // Earlier turns were added above: back onto the row that was at the top, so they
                    // arrive above the user rather than under the user's finger.
                    else if let a = keepAtTop { keepAtTop = nil; jumping = true; proxy.scrollTo(a, anchor: .top) }
                } else if jumping {
                    jumping = false
                    landed = true
                } else if landed && abs(new.y - old.y) > 0.5 {
                    scrolled("move")
                }
            }
            .onScrollPhaseChange { _, now in
                switch now {
                case .interacting, .tracking, .decelerating: scrolled("drag")
                // Let go with the very end on screen after scrolling there: following again, from the
                // next new item on. Not a jump now: the user is already looking at the end.
                case .idle:
                    if hisScroll && atEnd { atBottom = true; refollow("end") }
                default: break
                }
            }
            // Opening it lands; swiping back to it, with the page already landed, leaves it where it was.
            .onAppear { if !landed { toNewest(proxy) }; logShown("appear") }
            .onChange(of: newest) { _, n in logShown("newest") }
            .onChange(of: events.count) { _, _ in logShown("events") }
            .onChange(of: placeholders.count) { _, _ in logShown("placeholders") }
        }
        // In the corner of the GLASS, not of the safe area, which stops well short of the bottom while
        // the page scrolls on under it: a clear layer that reaches the screen's edge carries the button.
        .overlay {
            Color.clear
                .overlay(alignment: .bottom) {
                    if let ask { askCard(ask) } else if let handoff { handoffCard(handoff) }
                }
                .overlay(alignment: .bottomTrailing) {
                    // While the voice plays the crown is the watch's volume, not the scroll. Beside the
                    // stop glyph rather than in the other corner, where the display's curve cuts it off.
                    // Not while a dialog is waiting: the ask card holds the bottom of the glass then.
                    if ask == nil { HStack(spacing: 0) {
                        if speaker.isSpeaking {
                            VolumeKnob().frame(width: 44, height: 36).padding(.bottom, 4)
                        }
                        playButton
                    } }
                }
                .ignoresSafeArea(.container, edges: .bottom)
        }
        // **The name on the clock's line, in the same top strip as home** (`TopStrip`), and NO system
        // back arrow or toolbar: a toolbar row sits lower than the strip, pushes the page down and moves
        // the microphone indicator. A long name truncates before the clock.
        .navigationBarBackButtonHidden(true)
        .toolbar(.hidden, for: .navigationBar)
        .overlay(alignment: .top) {
            TopStrip {
                // **The name closes it**, as does a swipe right (above). The swipe back watchOS gives a
                // pushed view does not survive a page row that also takes sideways swipes.
                // A small chevron before the name says it is a way back without having to know it; the
                // name and the chevron are one button. An incident's name is red, a Codex session's blue.
                // Guarded: two taps close enough together that the first pop hasn't dismissed this
                // button yet would call removeLast() on an already-empty path and crash.
                Button { if !sessions.path.isEmpty { sessions.path.removeLast() } } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundColor(Color(hex: "#7d8894"))
                        Text(sessions.row(for: key)?.name ?? "")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundColor(nameInk)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .frame(maxHeight: .infinity)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        // A Codex session is framed blue while open. An incident is not framed: its red name says it.
        .overlay(RoundedRectangle(cornerRadius: 12)
            .stroke(codex && !incident ? SessionView.codexEdge : Color.clear, lineWidth: 2)
            .ignoresSafeArea()
            .allowsHitTesting(false))
        .task {
            sessions.markSeen(key)   // opening it is reading it, here as on the phone
            await sessions.loadLog(key)
        }
    }

    /// **The speaker glyph**: a tap plays this session's last reply out loud; HOLDING it turns speak mode
    /// on or off (`Sessions.toggleSpeakMode`, through the row's one hold gesture), and while the mode is on the glyph is white with a third
    /// wave instead of grey. While a reply plays the corner holds a stop and a pause, which becomes a play
    /// while paused: pausing keeps the place, so carrying on does not start the reply over. Bare glyphs
    /// over the page, so they cost no row. Their own gestures, so a tap on one is not the press the rest
    /// of the glass is.
    /// **The dialog the session is stopped on, answered here.** The notification carries the same two
    /// buttons and is swiped away by habit; this stays over the page until the dialog is answered
    /// anywhere, when the next `sessions` frame takes the prompt off the row. Buttons, so a press on one
    /// is not the press the rest of the glass is.
    private func askCard(_ ask: SessionRow.Ask) -> some View {
        let busy = answering == ask.id
        return VStack(alignment: .leading, spacing: 4) {
            // What it is for first, in the session's own words, then the call itself.
            if let desc = ask.desc {
                Text(desc)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundColor(Color(hex: "#ffe0ee"))
                    .lineLimit(3)
            }
            Text(ask.line)
                .font(.system(size: 10, design: .monospaced))
                .foregroundColor(Color(hex: "#ffc2de"))
                .lineLimit(ask.desc == nil ? 4 : 3)
            HStack(spacing: 6) {
                Button { answer(ask, "deny") } label: {
                    Text("Deny").font(.system(size: 13, weight: .semibold))
                        .frame(maxWidth: .infinity).padding(.vertical, 6)
                        .foregroundColor(Self.askInk)
                        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Self.askInk, lineWidth: 1))
                }
                .buttonStyle(.plain)
                Button { answer(ask, "allow") } label: {
                    Text("Approve").font(.system(size: 13, weight: .semibold))
                        .frame(maxWidth: .infinity).padding(.vertical, 6)
                        .foregroundColor(Color(hex: "#1a0711"))
                        .background(RoundedRectangle(cornerRadius: 8).fill(Self.askInk))
                }
                .buttonStyle(.plain)
            }
            .opacity(busy ? 0.4 : 1)
            .disabled(busy)
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 10).fill(Color(hex: "#2a0f1e")))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Self.askInk, lineWidth: 1))
        .padding(.horizontal, 6)
        .padding(.bottom, 4)
    }

    /// **A screen the session handed over**, waiting on a tap: its screenshot and what it needs. A tap
    /// opens it full screen (`HandoffView`), where taps and typing reach the real screen.
    private func handoffCard(_ h: SessionRow.Handoff) -> some View {
        Button { handoffOpen = h.id } label: {
            HStack(spacing: 6) {
                if let img = h.img { HubThumb(path: img).frame(width: 52, height: 34).clipShape(RoundedRectangle(cornerRadius: 4)) }
                Text(h.note ?? h.target).font(.system(size: 12, weight: .semibold)).lineLimit(2)
                    .foregroundColor(Color(hex: "#cfe5ff"))
                Spacer(minLength: 0)
            }
            .padding(8)
            .background(RoundedRectangle(cornerRadius: 10).fill(Color(hex: "#0f1a2a")))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(hex: "#4aa3ff"), lineWidth: 1))
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 6)
        .padding(.bottom, 4)
        .fullScreenCover(item: Binding(get: { handoffOpen.map { HandoffID(id: $0) } }, set: { handoffOpen = $0?.id })) {
            HandoffView(id: $0.id)
        }
    }

    private func answer(_ ask: SessionRow.Ask, _ decision: String) {
        answering = ask.id
        Hub.log("prompt-answer", ["row": key, "decision": decision])
        Task { @MainActor in
            await Hub.decidePrompt(ask.id, decision)
            await sessions.load()   // the row without its prompt, sooner than the frame if that is slow
            if answering == ask.id { answering = nil }
        }
    }

    @ViewBuilder private var playButton: some View {
        let reply = events.last(where: { $0.kind == "reply" })
        if reply != nil || sessions.speakMode {
            HStack(spacing: 0) {
                if speaker.isSpeaking {
                    glyph("stop.fill") { speaker.stop() }
                    glyph(speaker.paused ? "play.fill" : "pause.fill") {
                        speaker.paused ? speaker.unpause() : speaker.pause()
                    }
                } else {
                    Image(systemName: sessions.speakMode ? "speaker.wave.3.fill" : "speaker.wave.2.fill")
                        .font(.system(size: 13))
                        .foregroundColor(sessions.speakMode ? .white : Color(hex: "#7d8894"))
                        .frame(width: 36, height: 36)
                        .contentShape(Rectangle())
                        .onTapGesture { if let reply { speaker.speak(reply.text) } }
                        // Only says a finger is here; the row's hold does the toggle (`Sessions.speakerPressed`).
                        .simultaneousGesture(DragGesture(minimumDistance: 0)
                            .onChanged { _ in sessions.speakerPressed = true }
                            .onEnded { _ in sessions.speakerPressed = false })
                }
            }
            // Inset far enough to clear the display's corner curve.
            .padding(.trailing, 6)
            .padding(.bottom, 4)
        }
    }

    private func glyph(_ name: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: name)
                .font(.system(size: 13))
                .foregroundColor(Color(hex: "#7d8894"))
                .frame(width: 36, height: 36)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// The scroll id of the newest thing on the page. The user's newest words take the top, with what the
    /// session does about them underneath: words of the user's still on their way, else the last prompt since
    /// the last reply; with none, the last event — the reply when it lands.
    private var newest: String? {
        if let p = placeholders.last { return "ph\(p.msgId)" }
        let list = shown
        let lastReply = list.lastIndex { $0.kind == "reply" } ?? -1
        if let i = list.indices.reversed().first(where: { $0 > lastReply && list[$0].kind == "prompt" }) {
            return "ev\(list[i].seq)"
        }
        return list.last.map { "ev\($0.seq)" }
    }

    /// The top of the newest item at the top of the screen, or as near it as the end of the content
    /// allows: a short last item sits at the bottom with what came before it filling the screen.
    private func toNewest(_ proxy: ScrollViewProxy) {
        atBottom = false
        spot = newest
        toSpot(proxy)
    }

    /// The newest item is on screen with its top above the screen: the jump chevron has nothing to do.
    private var pastNewestTop: Bool {
        guard let n = newest else { return true }
        return rowSeen.contains(n) && !topSeen.contains(n)
    }

    /// Back onto the item the page is on, as the content re-lays out under it.
    private func toSpot(_ proxy: ScrollViewProxy) {
        guard let id = spot ?? newest else { return }
        jumping = true
        proxy.scrollTo(id, anchor: .top)
    }

    /// **What the screen actually holds**, logged whenever the reason it might be wrong changes: the
    /// data arriving, the anchor moving, or the page opening. A report of something wrong on the wrist
    /// is otherwise unreproducible — the `detail` log line is what the HUB sent, not what this page did
    /// with it, and those two can differ (a stale anchor, a scroll that never followed, a turn dropped
    /// by `newest`'s own rule).
    private func logShown(_ why: String) {
        let list = shown
        Hub.log("session-shown", [
            "why": why, "row": key, "newest": newest ?? "", "following": following, "landed": landed,
            "events": events.count, "last": sessions.logs[key]?.last ?? 0, "placeholders": placeholders.count,
            "tail": list.suffix(3).map { "\($0.kind):\($0.text.prefix(30))" }.joined(separator: " | "),
        ])
    }

    /// Following the newest again: the user let go at the very end.
    private func refollow(_ why: String) {
        hisScroll = false
        guard !following else { return }
        following = true
        keepFrom = nil
        Hub.log("follow", ["on": true, "why": why])
    }

    /// The user moved the page: it is the user's until the user lets go at the very end.
    private func scrolled(_ how: String) {
        atBottom = false
        hisScroll = true
        guard following else { return }
        following = false
        keepFrom = shown.first?.seq
        Hub.log("follow", ["on": false, "why": how])
    }

    private struct Scroll: Equatable { let y: CGFloat; let h: CGFloat }

    private var content: some View {
        // An ordinary gap between items. What is above the newest one when it lands stays on screen,
        // under the top strip's shade.
        let (shown, more) = window
        return VStack(alignment: .leading, spacing: Landing.itemGap) {
            // **Scrolled to the very top lays out more** (`turns`). Asked of a marker's visibility, not
            // of offsets, which this scroll view reports unreliably (docs/WATCH.md); only after the user's own
            // scroll, so the page laying out never asks.
            if more {
                Color.clear.frame(height: 1)
                    .onScrollVisibilityChange(threshold: 1) { seen in
                        guard seen, !following, keepAtTop == nil else { return }
                        keepAtTop = shown.first.map { "ev\($0.seq)" }
                        turns += Self.turnStep
                        Hub.log("session-more", ["row": key, "turns": turns])
                    }
            }
            ForEach(shown, id: \.seq) { e in
                row(e).id("ev\(e.seq)")
                    .edgesSeen("ev\(e.seq)", any: $rowSeen, top: $topSeen)
            }
            // The user's words on their way from this watch, dimmed until the hub has them.
            ForEach(placeholders, id: \.msgId) { p in
                words(p.text).opacity(0.5).id("ph\(p.msgId)")
            }
            // The agents it started that are still going, whether or not its turn is: a tap opens one.
            // Not events, so never what the page lands on.
            let live = sessions.agents(in: key, under: nil).filter(\.running)
            ForEach(live) { AgentRow(agent: $0) }
            // The turn is over but work it started goes on: a background shell, and a background agent
            // with no row of its own above, until the host says they have finished.
            if let row = sessions.row(for: key), row.inBackground, let bg = row.background {
                BackgroundWork(agents: unlisted(bg.agents, live), shells: bg.shells ?? [], shell: bg.shell)
            }
        }
        // At least a screen tall, so a short conversation's blank space below the last line is still
        // tappable: the tap gesture and its hit-testing (below) are on this view's own frame, which
        // without a minimum is only as tall as the text, leaving the rest of the visible screen dead —
        // no press, and no way to stop a reply mid-speech by tapping there.
        .frame(maxWidth: .infinity, minHeight: WKInterfaceDevice.current().screenBounds.height, alignment: .topLeading)
        .contentShape(Rectangle())
    }

    /// Of the machine's own list of background agents, the ones the hub has no row for.
    private func unlisted(_ labels: [String], _ live: [SessionAgent]) -> [String] {
        var mine = live.map(\.label)
        return labels.filter { l in
            guard let i = mine.firstIndex(of: l) else { return true }
            mine.remove(at: i)
            return false
        }
    }

    /// One event, in the colours of `Ink`: the user's words a soft blue (dimmed while queued, not yet read),
    /// a tool call violet and cut to two lines, what the session says between calls grey, its reply
    /// white — the same as home's `ActivityLines` and `ThreadRow`, so who said what reads the same on
    /// every page.
    @ViewBuilder private func row(_ e: SessionEvent) -> some View {
        switch e.kind {
        case "prompt":
            words(e.text).opacity(e.seen == false ? 0.5 : 1)
        case "tool":
            // An agent that is over stands where it was started.
            if let a = sessions.agents(in: key, under: nil).first(where: { !$0.running && $0.call == e.id }) { AgentRow(agent: a) }
            else { StepRow(event: e) }
        default:
            StepRow(event: e)
        }
    }

    /// The user's side of the conversation, drawn as the prompt page draws the user's words.
    private func words(_ text: String) -> some View {
        let said = SaidPictures.split(text)
        return VStack(alignment: .leading, spacing: 4) {
            SentPictures(names: said.names)
            if said.names.isEmpty || !said.words.isEmpty { Text(inlineMarkdown(said.words)) }
        }
        .foregroundColor(Ink.mine)
        .font(.system(size: 12, weight: .medium))
        .mine()
    }

    @ViewBuilder private var status: some View {
        if let failure = sessions.failures[key] {
            VStack(alignment: .leading, spacing: 6) {
                switch failure {
                case .micDenied:
                    Image(systemName: "mic.slash").foregroundColor(.gray)
                case .message(let m):
                    Text(m)
                        .foregroundColor(.red)
                        .font(.system(size: 11))
                        .lineLimit(3)
                }
                Button("Retry") { sessions.retry(key) }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }
        }
    }
}


/// What a session still has running in the background after its reply, in the working green under a
/// pulsing mark: one line per background agent and per background shell, each by its description.
private struct BackgroundWork: View {
    let agents: [String]
    let shells: [String]
    let shell: Bool
    @State private var lit = false

    var body: some View {
        if !agents.isEmpty || !shells.isEmpty || shell { HStack(alignment: .top, spacing: 4) {
            Circle().stroke(Color.green, lineWidth: 1.5).frame(width: 7, height: 7)
                .opacity(lit ? 1 : 0.3)
                .padding(.top, 3)
                .onAppear { withAnimation(.easeInOut(duration: 0.8).repeatForever(autoreverses: true)) { lit = true } }
            VStack(alignment: .leading, spacing: 2) {
                ForEach(Array(agents.enumerated()), id: \.offset) { _, a in line("agent", a) }
                ForEach(Array(shells.enumerated()), id: \.offset) { _, s in line("shell", s) }
                if shell && shells.isEmpty { line("shell", nil) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading) }
    }

    private func line(_ kind: String, _ text: String?) -> some View {
        (Text(kind).foregroundColor(Color.green.opacity(0.6))
            + Text(text.map { " " + $0 } ?? "").foregroundColor(Color.green.opacity(0.9)))
            .font(.system(size: 10, design: .monospaced))
            .lineLimit(2)
    }
}
