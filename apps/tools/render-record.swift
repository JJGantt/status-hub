import SwiftUI
import AppKit

// Renders the Record widget's views to PNGs at device point sizes.
//   swiftc -O tools/render-record.swift Controls/RecordView.swift -o /tmp/render-record && /tmp/render-record <outdir>
@main
enum Render {
    static func main() {
        let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "."
        MainActor.assumeIsolated {
            shoot(AnyView(RecordTile().background(recordRed)), "\(out)/record-small.png", CGSize(width: 170, height: 170))
            shoot(AnyView(RecordCircle().foregroundStyle(.white).background(Circle().fill(.white.opacity(0.2))).background(.black)),
                  "\(out)/record-circular.png", CGSize(width: 76, height: 76))
        }
    }
}

@MainActor
func shoot(_ view: AnyView, _ path: String, _ size: CGSize) {
    let r = ImageRenderer(content: view.frame(width: size.width, height: size.height))
    r.scale = 3
    guard let tiff = r.nsImage?.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
          let png = rep.representation(using: .png, properties: [:]) else { print("failed: \(path)"); exit(1) }
    do { try png.write(to: URL(fileURLWithPath: path)) } catch { print("failed: \(error)"); exit(1) }
    print("wrote \(path)")
}
