// The quiz: write the questions on the left, run the game on the right. Phones answer from Beam's
// join page; the room watches the "Quiz" scene.

import SwiftUI

struct QuizQuestion: Codable, Equatable, Identifiable {
    var text = ""
    var answers = ["", "", "", ""]
    var correct = 0
    var seconds = 20
    /// For the list only; not saved.
    var id = UUID()
    private enum CodingKeys: String, CodingKey { case text, answers, correct, seconds }
}

struct QuizState: Decodable, Equatable {
    struct Standing: Decodable, Equatable { var name: String; var score: Int }
    var phase = "off"
    var index = 0
    var total = 0
    var question = ""
    var answers: [String] = []
    var correct = 0
    var counts: [Int] = []
    var answered = 0
    var players = 0
    var secondsLeft = 0
    var board: [Standing] = []
    var teams = 0
}

struct Quiz: View {
    static let id = "quiz"
    var model: EngineModel
    @State private var questions: [QuizQuestion] = []
    @State private var loaded = false
    @AppStorage("quizTeams") private var teams = 0

    var body: some View {
        HStack(spacing: 0) {
            editor.disabled(!loaded)
            Divider()
            // Four looks a second keeps the countdown honest.
            TimelineView(.periodic(from: .now, by: 0.25)) { _ in game(model.quizState()) }
                .frame(width: 360)
        }
        .onAppear {
            guard let saved = model.quizQuestions() else { return }
            questions = saved
            loaded = true
        }
        .onChange(of: questions) { if loaded { model.saveQuiz(questions) } }
    }

    private var editor: some View {
        Form {
            HStack {
                Button("Import…") { if let imported = model.importQuiz() { questions = imported } }
                Button("Export…") { model.exportQuiz(questions) }
                    .disabled(questions.isEmpty)
            }
            ForEach($questions) { $question in
                let number = (questions.firstIndex { $0.id == question.id } ?? 0) + 1
                Section("Question \(number)") {
                    TextField("Question", text: $question.text, prompt: Text("What is the question?"))
                    ForEach(0..<4, id: \.self) { i in
                        HStack {
                            Button("Answer \(i + 1) is right", systemImage: question.correct == i ? "checkmark.circle.fill" : "circle") {
                                question.correct = i
                            }
                            .labelStyle(.iconOnly).buttonStyle(.plain)
                            .foregroundStyle(question.correct == i ? .green : .secondary)
                            .accessibilityValue(question.correct == i ? "Marked" : "")
                            TextField("Answer \(i + 1)", text: $question.answers[i], prompt: Text(i < 2 ? "Answer" : "Answer, if you want one"))
                        }
                    }
                    Stepper("\(question.seconds) seconds to answer", value: $question.seconds, in: 5...120, step: 5)
                    Button("Remove question \(number)", role: .destructive) { questions.removeAll { $0.id == question.id } }
                }
            }
            Button("Add a question") { questions.append(QuizQuestion()) }
                .disabled(questions.count >= 100)
        }
        .formStyle(.grouped)
    }

    @ViewBuilder private func game(_ state: QuizState) -> some View {
        Form {
            Section("Game") {
                if state.phase == "off" {
                    Picker("Teams", selection: $teams) {
                        Text("No teams").tag(0)
                        ForEach(2...5, id: \.self) { Text("\($0) teams").tag($0) }
                    }
                    Button("Start a quiz") { model.startQuiz(teams: teams) }
                        .disabled(questions.isEmpty)
                    Text("Players scan the code on the screen and pick a name. Faster right answers score more. Teams are dealt for you, and a team scores its players' average.")
                        .foregroundStyle(.secondary)
                } else {
                    LabeledContent("Players", value: "\(state.players)")
                    Button(nextLabel(state)) { model.nextQuiz(state.phase) }
                        .keyboardShortcut(.defaultAction)
                    Button("End the quiz") { model.endQuiz() }
                }
                if !model.message.isEmpty { Text(model.message).foregroundStyle(.red) }
            }
            if state.phase == "question" || state.phase == "reveal" {
                Section("Question \(state.index + 1) of \(state.total)") {
                    Text(state.question).bold()
                    if state.phase == "question" {
                        LabeledContent("Time left", value: "\(state.secondsLeft)")
                        LabeledContent("Answered", value: "\(state.answered) of \(state.players)")
                    }
                    ForEach(Array(state.answers.enumerated()), id: \.offset) { i, answer in
                        LabeledContent {
                            Text(state.phase == "reveal" && i < state.counts.count ? "\(state.counts[i])" : "")
                        } label: {
                            Label(answer, systemImage: i == state.correct ? "checkmark.circle.fill" : "circle")
                        }
                    }
                }
            }
            if !state.board.isEmpty {
                Section(state.phase == "lobby" ? "Joined" : "Leaderboard") {
                    ForEach(Array(state.board.enumerated()), id: \.offset) { i, standing in
                        LabeledContent("\(i + 1). \(standing.name)", value: state.phase == "lobby" ? "" : "\(standing.score)")
                    }
                }
            }
        }
        .formStyle(.grouped)
    }

    private func nextLabel(_ state: QuizState) -> String {
        switch state.phase {
        case "lobby": "Ask the first question"
        case "question": "Close the question now"
        case "reveal": state.index + 1 < state.total ? "Show the leaderboard" : "Show the winners"
        case "scores": "Ask the next question"
        default: "Finish"
        }
    }
}
