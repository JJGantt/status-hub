import SwiftUI
import WatchKit

/// A handoff as `/api/handoffs/:id` answers (status-hub routes/handoffs.js).
struct HandoffState: Decodable, Equatable {
    let id: String
    let note: String?
    let target: String
    let status: String
    let seq: Int
    let img: String?
    let width: Int?
    let height: Int?
    /// Clicks and keys done so far: one the agent refused, because the screen had changed, does not move it.
    let taps: Int?
    let error: String?
    /// Cropped to the part that matters; `whole` is the toggle to see the whole window or page.
    let framed: Bool?
    let whole: Bool?
    var open: Bool { status == "new" || status == "open" }
}

struct HandoffID: Identifiable { let id: String }

/// **The screen a session handed over, full screen** (docs/HANDOFFS.md). A still picture of it, over the whole
/// display. Touching it clicks nothing: a tap puts a target there, a drag moves the target wherever the finger is,
/// the crown zooms in on it, and the Click button clicks that spot on the real screen. Then a fresh picture
/// arrives. Everything else is behind the one other button. Followed with a held request per screenshot, never a
/// timer. Where the picture and the target are is `HandoffAim`.
struct HandoffView: View {
    let id: String
    @Environment(\.dismiss) private var dismiss
    @State private var state: HandoffState?
    @State private var image: UIImage?
    /// The `seq` of the picture on screen: what a target is aimed on. `state` can be past it when a picture failed to load.
    @State private var shown = 0
    @State private var busy = false
    @State private var aim = HandoffAim()
    @State private var zoom = 1.0
    /// How far the finger had moved at the last step of a drag; nil with no drag under way.
    @State private var dragged: CGSize?
    /// The count of clicks done when one was sent, to tell a click that was made from one refused.
    @State private var clicksBefore: Int?
    @State private var menu = false
    @FocusState private var crown: Bool

    private static let ink = Color(hex: "#ff3b6b")
    private var live: Bool { state?.open == true && !busy }

    var body: some View {
        GeometryReader { geo in
            ZStack {
                picture(geo.size)
                if dragged == nil { controls }
            }
            .frame(width: geo.size.width, height: geo.size.height)
        }
        .ignoresSafeArea()
        .background(Color.black.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        ._statusBarHidden(true)   // the app's own does not reach a cover, and the clock sits on the picture
        .focusable()
        .focused($crown)
        .digitalCrownRotation($zoom, from: 1, through: 6, by: 0.1, sensitivity: .medium,
                              isContinuous: false, isHapticFeedbackEnabled: true)
        .onChange(of: zoom) { _, z in aim.zoom(to: z) }
        .onAppear { crown = true }
        .sheet(isPresented: $menu, onDismiss: { crown = true }) { more }
        .task { await follow() }
    }

    @ViewBuilder private func picture(_ size: CGSize) -> some View {
        if let image {
            ZStack(alignment: .topLeading) {
                Color.black
                Image(uiImage: image).resizable()
                    .frame(width: aim.size.width, height: aim.size.height)
                    .offset(x: aim.origin.x, y: aim.origin.y)
                    .opacity(busy ? 0.55 : 1)
                if let p = aim.point { target.position(p) }
            }
            .frame(width: size.width, height: size.height, alignment: .topLeading)
            .clipped()
            .contentShape(Rectangle())
            .gesture(touch)
            .onAppear { lay(image, size) }
            .onChange(of: image) { _, new in lay(new, size) }
            .onChange(of: size) { _, now in lay(image, now) }
        } else if let s = state, !s.open {
            Text(s.status == "failed" ? (s.error ?? "Failed") : s.status.capitalized)
        } else {
            ProgressView()
        }
    }

    private func lay(_ image: UIImage, _ size: CGSize) {
        aim.lay(image.size, in: size)
        zoom = aim.zoom
    }

    /// Open in the middle, so what it is on shows; the same size at every zoom; white edged in black, to read on any page.
    private var target: some View {
        ZStack {
            Circle().stroke(.black, lineWidth: 4).frame(width: 24, height: 24)
            Circle().stroke(busy ? .white : Self.ink, lineWidth: 2).frame(width: 24, height: 24)
            Circle().fill(Self.ink).frame(width: 3, height: 3)
        }
        .accessibilityElement()
        .accessibilityIdentifier("target")
    }

    /// A touch that stays put is a tap; one that moves drags the target, or brings it to where the touch began.
    private var touch: some Gesture {
        DragGesture(minimumDistance: 0)
            .onChanged { v in
                guard live, dragged != nil || hypot(v.translation.width, v.translation.height) > 6 else { return }
                if dragged == nil, aim.target == nil, !aim.place(v.startLocation, on: shown) { return }
                let d = dragged ?? .zero
                aim.move(CGSize(width: v.translation.width - d.width, height: v.translation.height - d.height), on: shown)
                dragged = v.translation
            }
            .onEnded { v in
                defer { dragged = nil }
                guard live, dragged == nil else { return }
                if aim.place(v.location, on: shown) { WKInterfaceDevice.current().play(.click) }
            }
    }

    private var controls: some View {
        HStack {
            Button { menu = true } label: {
                Image(systemName: "ellipsis").font(.system(size: 14, weight: .bold)).foregroundColor(.white)
                    .frame(width: 32, height: 32)
                    .background(Circle().fill(Color(hex: "#161c22").opacity(0.85)))
                    .frame(width: 46, height: 46).contentShape(Rectangle())
            }
            .accessibilityLabel("More")
            Spacer(minLength: 0)
            if aim.target != nil {
                Button(action: click) {
                    Text("Click").font(.system(size: 15, weight: .bold)).foregroundColor(.white)
                        .padding(.horizontal, 16).frame(height: 32)
                        .background(Capsule().fill(Self.ink))
                        .frame(height: 46).contentShape(Rectangle())
                }
                .disabled(!live)
                .opacity(live ? 1 : 0.5)
            }
        }
        .buttonStyle(.plain)
        // Far enough in to clear the display's corner curve.
        .padding(.horizontal, 12)
        .padding(.bottom, 4)
        .frame(maxHeight: .infinity, alignment: .bottom)
    }

    /// Everything that is not aiming and clicking. Close leaves the ask as it is; Cancel and Done end it.
    private var more: some View {
        List {
            Group {
                TextFieldLink(prompt: Text(state?.note ?? "")) {
                    Label("Type", systemImage: "keyboard")
                } onSubmit: { text in
                    menu = false
                    if !text.isEmpty { aim.clear(); act(["kind": "text", "text": text]) }
                }
                row("Enter", "return") { aim.clear(); act(["kind": "key", "key": "enter"]) }
                if state?.framed == true {
                    row(state?.whole == true ? "Crop" : "Whole screen", state?.whole == true ? "crop" : "arrow.up.left.and.arrow.down.right") {
                        aim.clear(); act(["kind": "view"])
                    }
                }
                row("Refresh", "arrow.clockwise") { act(["kind": "refresh"]) }
                row("Done", "checkmark") { act(["kind": "done"]) }
                row("Cancel", "xmark") { act(["kind": "cancel"]) }
            }
            .disabled(!live)
            row("Close", "chevron.down") { dismiss() }
        }
    }

    private func row(_ name: String, _ glyph: String, _ go: @escaping () -> Void) -> some View {
        Button { menu = false; go() } label: { Label(name, systemImage: glyph) }
    }

    private func click() {
        guard live, let t = aim.target else { return }
        clicksBefore = state?.taps ?? 0
        act(["kind": "tap", "x": t.x, "y": t.y, "seq": aim.pressed(at: Date())])
    }

    /// The picture that followed a click. Made, the target is gone; refused because the screen had changed, it stays
    /// on the new picture for him to put right.
    private func answered(_ s: HandoffState) {
        guard let was = clicksBefore else { return }
        clicksBefore = nil
        let made = s.taps.map { $0 > was } ?? true
        if made { aim.clear() }
        Hub.log("handoff-click", ["made": made, "seq": s.seq])
        WKInterfaceDevice.current().play(made ? .success : .failure)
    }

    private func act(_ body: [String: Any]) {
        guard let s = state, s.open else { return }
        busy = true
        var b = body
        if b["seq"] == nil { b["seq"] = s.seq }
        let trips = Hub.requestMark(), sent = Date()
        Task {
            do { try await Hub.handoffAct(id, b) } catch {
                Hub.log("error", HandoffMiss.line("\(body["kind"] ?? "") not sent", error,
                                                  away: Hub.backgrounded(error, since: trips), waited: Date().timeIntervalSince(sent)))
                // The target stays and Click is ready again, with the failure felt on the wrist. Never sent again
                // by itself, since it would click the real screen with nobody looking.
                clicksBefore = nil
                busy = false
                WKInterfaceDevice.current().play(.failure)
            }
        }
    }

    /// One held request per screenshot, for as long as the handoff is open and this view is up.
    private func follow() async {
        var after = -1
        while !Task.isCancelled {
            let trips = Hub.requestMark(), asked = Date()
            do {
                let s = try await Hub.handoff(id, after: after, wait: after < 0 ? 0 : 40)
                if s.seq > after, let path = s.img {
                    do {
                        image = try await HubImageCache.load(path, maxPixels: 1400)
                        shown = s.seq
                        aim.replaced(by: s.seq, at: Date())
                    } catch {
                        if Task.isCancelled { return }
                        let away = Hub.backgrounded(error, since: trips)
                        Hub.log("error", HandoffMiss.line("screenshot \(path) did not load", error,
                                                          away: away, waited: Date().timeIntervalSince(asked)))
                        // Cut off with the app away: this screenshot is asked for again, and until it is here
                        // `state` stays on the one showing.
                        if away {
                            try? await Task.sleep(for: .seconds(3))
                            continue
                        }
                    }
                    after = s.seq
                    answered(s)
                    busy = false
                }
                state = s
                if !s.open {
                    try? await Task.sleep(for: .seconds(1.2))
                    dismiss()
                    return
                }
            } catch {
                if Task.isCancelled { return }
                Hub.log("error", HandoffMiss.line("\(id) read failed", error,
                                                  away: Hub.backgrounded(error, since: trips), waited: Date().timeIntervalSince(asked)))
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }
}
