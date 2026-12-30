// The light sequencer: a drum machine's grid, one row for each group of phones.

import SwiftUI

struct Sequencer: View {
    var model: EngineModel

    var body: some View {
        let online = model.beam?.phones.filter(\.online) ?? []
        HStack {
            Button(model.sequenceStart == nil ? "Play" : "Stop") {
                model.sequenceStart == nil ? model.playSequence() : model.beamStop()
            }
            Button("Randomize", systemImage: "dice") { model.steps = (0..<4).map { _ in random() } }
            Button("Clear") { model.steps = [0, 0, 0, 0] }
        }
        TimelineView(.periodic(from: .now, by: 0.03)) { context in
            let now = step(at: context.date)
            VStack(spacing: 4) {
                ForEach(0..<4, id: \.self) { row in
                    HStack(spacing: 2) {
                        Text("\(row + 1)")
                            .frame(width: 12)
                            .help("\(online.filter { Int($0.number - 1) % 4 == row }.count) phones")
                        ForEach(0..<16, id: \.self) { cell($0, row, playing: now == $0) }
                        Button { model.steps[row] = random() } label: { Image(systemName: "dice") }
                            .buttonStyle(.borderless)
                            .accessibilityLabel("Randomize group \(row + 1)")
                    }
                }
            }
        }
        Text("Phones take turns joining groups 1 to 4.").font(.caption).foregroundStyle(.secondary)
    }

    private func cell(_ step: Int, _ row: Int, playing: Bool) -> some View {
        let on = model.steps[row] >> step & 1 == 1
        // A gap and a shade mark each beat of four.
        let off = Color.primary.opacity(step / 4 % 2 == 0 ? 0.18 : 0.09)
        return Button { model.steps[row] ^= 1 << step } label: {
            RoundedRectangle(cornerRadius: 3)
                .fill(on ? [Color.red, .orange, .green, .blue][row] : off)
                .overlay { if playing { RoundedRectangle(cornerRadius: 3).strokeBorder(.primary, lineWidth: 2) } }
                .frame(maxWidth: .infinity, minHeight: 22, maxHeight: 22)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Group \(row + 1), step \(step + 1)")
        .accessibilityValue(on ? "On" : "Off")
    }

    private func step(at date: Date) -> Int? {
        guard let start = model.sequenceStart, date >= start else { return nil }
        return Int(date.timeIntervalSince(start) / (15 / model.bpm)) % 16
    }

    /// Never empty, so a roll of the dice always does something.
    private func random() -> UInt16 {
        // Mostly sparse, which reads as a rhythm and not as a flicker.
        let busy = Double.random(in: 0.15...0.55)
        let row = (0..<16).reduce(UInt16(0)) { bits, step in Double.random(in: 0..<1) < busy ? bits | 1 << step : bits }
        return row == 0 ? 1 : row
    }
}
