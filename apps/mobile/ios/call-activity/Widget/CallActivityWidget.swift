import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

@main
struct AvatarWidgets: WidgetBundle {
    var body: some Widget { CallActivityWidget() }
}

struct CallActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AvatarCallAttributes.self) { context in
            HStack(spacing: 12) {
                AvatarIcon(size: 44)
                CallTitle(context: context).frame(maxWidth: .infinity, alignment: .leading)
                CallButtons(state: context.state)
            }
            .padding(16)
            .activityBackgroundTint(.black)
            .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { AvatarIcon(size: 40).padding(.leading, 4) }
                DynamicIslandExpandedRegion(.center) { CallTitle(context: context) }
                DynamicIslandExpandedRegion(.bottom) { CallButtons(state: context.state).padding(.top, 4) }
            } compactLeading: {
                AvatarIcon(size: 22)
            } compactTrailing: {
                Image(systemName: context.state.muted ? "mic.slash.fill" : "waveform")
                    .foregroundStyle(context.state.muted ? .red : .green)
                    .accessibilityLabel(context.state.muted ? "Muted" : "In a call")
            } minimal: {
                AvatarIcon(size: 22)
            }
        }
    }
}

private struct AvatarIcon: View {
    let size: CGFloat
    var body: some View {
        Image("AvatarIcon").resizable().scaledToFit().frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: size * 0.225, style: .continuous))
            .accessibilityHidden(true)
    }
}

private struct CallTitle: View {
    let context: ActivityViewContext<AvatarCallAttributes>
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("Avatar").font(.headline).foregroundStyle(.white).lineLimit(1)
                // A timer takes all the width it can get, so only the room it needs is reserved.
                Text("0:00:00").fixedSize().hidden().overlay(alignment: .leading) {
                    Text(timerInterval: context.attributes.startedAt...Date.distantFuture, countsDown: false)
                }
                .font(.caption.monospacedDigit()).foregroundStyle(.white.opacity(0.7))
            }
            Text(context.state.muted ? "Muted" : context.state.outputName)
                .font(.caption).foregroundStyle(.white.opacity(0.7)).lineLimit(1)
        }
    }
}

private struct CallButtons: View {
    let state: AvatarCallAttributes.ContentState
    private var output: String {
        switch state.output {
        case "speaker": "speaker.wave.2.fill"
        case "headset": "headphones"
        default: "iphone"
        }
    }
    var body: some View {
        HStack(spacing: 10) {
            button("output", output, "Change audio output. Now \(state.outputName)", on: state.output != "phone")
            button("mute", state.muted ? "mic.slash.fill" : "mic.fill", state.muted ? "Unmute" : "Mute", on: state.muted)
            button("end", "phone.down.fill", "End call", tint: .red)
        }
    }
    private func button(_ action: String, _ symbol: String, _ label: String, on: Bool = false, tint: Color? = nil) -> some View {
        Button(intent: CallControlIntent(action)) {
            Image(systemName: symbol).font(.system(size: 17, weight: .semibold))
                .foregroundStyle(tint == nil && on ? .black : .white)
                .frame(width: 44, height: 44)
                .background(Circle().fill(tint ?? .white.opacity(on ? 1 : 0.18)))
        }
        .buttonStyle(.plain).accessibilityLabel(label)
    }
}
