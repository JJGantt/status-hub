import ImageIO
import SwiftUI

/// **An image in a reply** (`MarkdownBlock.image`): a picture a session or the orchestrator stored with
/// data-layer share_image, fetched from the hub's `/img/<name>` with the watch's token. Drawn at the
/// reply's width; a tap opens it full screen, where the Digital Crown zooms and a drag moves it.
///
/// Decoded straight to a thumbnail (ImageIO) rather than as the full picture: a phone photo is 12
/// megapixels, which is far more memory than a watch app gets to spend on one line of a reply.
struct HubImage: View {
    let path: String
    let caption: String
    var size: CGFloat = 13
    /// The tallest it is drawn inline; nil takes the full width whatever the height.
    var maxHeight: CGFloat? = nil
    /// The hub may no longer hold it (a sent picture is kept 7 days): a 404 is then no failure.
    var expires = false
    @State private var image: UIImage?
    @State private var failed = false
    @State private var open = false
    @Environment(\.scenePhase) private var phase

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Group {
                if let image {
                    Image(uiImage: image).resizable().scaledToFit()
                        .frame(maxHeight: maxHeight)
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                        .onTapGesture { open = true }
                } else if failed {
                    Image(systemName: "photo").font(.system(size: 22)).foregroundStyle(.gray)
                        .frame(maxWidth: .infinity, minHeight: 60)
                } else {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 60)
                }
            }
            if !caption.isEmpty {
                Text(caption).font(.system(size: size - 2)).foregroundStyle(.gray)
            }
        }
        // Keyed on the scene being active too, so a load the background cut off runs again on return.
        .task(id: "\(path)|\(phase == .active)") {
            guard image == nil else { return }
            do { image = try await HubImageCache.load(path, maxPixels: 480); failed = false } catch {
                // The view going away (a re-render, a scroll, the scene leaving active) cancels this
                // task; that is an intended stop, not a failed load.
                if Task.isCancelled || (error as? URLError)?.code == .cancelled {
                    Hub.log("reply-image-cancelled", ["path": path])
                    return
                }
                // Out of front with no route: counted (lib/clientfail.js), and loaded again on return.
                if Hub.outOfFront(error) {
                    Hub.log("reply-image-deferred", ["level": "warn", "path": path,
                                                     "error": error])
                    return
                }
                failed = true
                if expires, case HubError.status(404) = error { return }   // logged by `Hub.requestFailed`
                Hub.log("error", ["msg": "reply image \(path) did not load: \(String(describing: error).prefix(160))"])
            }
        }
        .fullScreenCover(isPresented: $open) { HubImageFull(path: path, preview: image) }
    }
}

/// The pictures the user sent with a message, above their words; each opens full screen on a tap.
struct SentPictures: View {
    let names: [String]
    var body: some View {
        ForEach(Array(names.enumerated()), id: \.offset) { _, n in
            HubImage(path: SaidPictures.path(n), caption: "", maxHeight: 90, expires: true)
        }
    }
}

/// Full screen: fitted at first; the crown zooms (1-6x), a drag pans, a double tap goes back to fitted.
/// Loads a sharper copy than the inline one, showing the inline one until it arrives.
private struct HubImageFull: View {
    let path: String
    let preview: UIImage?
    @State private var sharp: UIImage?
    @State private var zoom = 1.0
    @State private var offset = CGSize.zero
    @State private var drag = CGSize.zero

    var body: some View {
        GeometryReader { geo in
            if let img = sharp ?? preview {
                Image(uiImage: img).resizable().scaledToFit()
                    .frame(width: geo.size.width, height: geo.size.height)
                    .scaleEffect(zoom)
                    .offset(x: offset.width + drag.width, y: offset.height + drag.height)
                    .gesture(DragGesture()
                        .onChanged { drag = $0.translation }
                        .onEnded { v in
                            offset.width += v.translation.width
                            offset.height += v.translation.height
                            drag = .zero
                        })
                    .onTapGesture(count: 2) { zoom = 1; offset = .zero }
            } else {
                ProgressView().frame(width: geo.size.width, height: geo.size.height)
            }
        }
        .ignoresSafeArea()
        .focusable()
        .digitalCrownRotation($zoom, from: 1, through: 6, by: 0.1, sensitivity: .medium,
                              isContinuous: false, isHapticFeedbackEnabled: true)
        .onChange(of: zoom) { _, z in if z <= 1.01 { offset = .zero } }
        .task { sharp = try? await HubImageCache.load(path, maxPixels: 1400) }
    }
}

/// Decoded images by path and size, so scrolling a reply back into view does not fetch it again.
enum HubImageCache {
    private static let cache = NSCache<NSString, UIImage>()

    static func load(_ path: String, maxPixels: Int) async throws -> UIImage {
        let key = "\(path)@\(maxPixels)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        let data = try await Hub.image(path)
        guard let src = CGImageSourceCreateWithData(data as CFData, nil),
              let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true,
                  kCGImageSourceCreateThumbnailWithTransform: true,
                  kCGImageSourceThumbnailMaxPixelSize: maxPixels,
              ] as CFDictionary)
        else { throw HubImageError.undecodable }
        let img = UIImage(cgImage: cg)
        cache.setObject(img, forKey: key)
        return img
    }
}

enum HubImageError: Error { case undecodable }

/// A small fixed-size thumbnail of a hub image, cropped to fill (the handoff card's screenshot).
struct HubThumb: View {
    let path: String
    @State private var image: UIImage?
    /// The path `image` was loaded from.
    @State private var loaded: String?
    @Environment(\.scenePhase) private var phase
    var body: some View {
        Group {
            if let image { Image(uiImage: image).resizable().scaledToFill() } else { Color(hex: "#11151b") }
        }
        // Keyed on the scene being active too, as `HubImage` is: a load cut off with the app away runs again.
        .task(id: "\(path)|\(phase == .active)") {
            guard loaded != path else { return }
            do { image = try await HubImageCache.load(path, maxPixels: 160); loaded = path } catch {
                if Task.isCancelled { return }
                if Hub.outOfFront(error) {
                    Hub.log("thumbnail-deferred", ["level": "warn", "path": path, "error": error])
                } else { Hub.log("error", ["msg": "thumbnail \(path) did not load: \(String(describing: error).prefix(160))"]) }
            }
        }
    }
}
