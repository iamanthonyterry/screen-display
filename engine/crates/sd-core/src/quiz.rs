//! Beam's quiz: the host asks, phones answer against the clock, faster right answers score more.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub const MAX_QUESTIONS: usize = 100;
pub const MAX_ANSWERS: usize = 4;
/// As many as the leaderboard screen has room for.
pub const TEAMS: [&str; 5] = ["Red team", "Blue team", "Green team", "Gold team", "Grey team"];
/// What a right answer is worth at once; at the last moment it is worth half.
pub const TOP_POINTS: u32 = 1000;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Question {
    pub text: String,
    /// Two to four.
    pub answers: Vec<String>,
    pub correct: usize,
    #[serde(default = "twenty")]
    pub seconds: u32,
}

fn twenty() -> u32 {
    20
}

/// The questions as they can be asked, or what is wrong with the first that can't.
pub fn checked(mut questions: Vec<Question>) -> Result<Vec<Question>, String> {
    if questions.len() > MAX_QUESTIONS {
        return Err(format!("A quiz holds {MAX_QUESTIONS} questions"));
    }
    for (i, q) in questions.iter_mut().enumerate() {
        let bad = |why: &str| Err(format!("Question {}: {why}", i + 1));
        q.text = q.text.trim().chars().take(200).collect();
        for a in &mut q.answers {
            *a = a.trim().chars().take(80).collect();
        }
        // Empty answers are boxes the host left blank; the right one moves up with the rest.
        let right = q.answers.get(q.correct).cloned().unwrap_or_default();
        let before = q.answers.iter().take(q.correct).filter(|a| !a.is_empty()).count();
        q.answers.retain(|a| !a.is_empty());
        q.correct = before;
        if q.text.is_empty() {
            return bad("write the question");
        }
        if !(2..=MAX_ANSWERS).contains(&q.answers.len()) {
            return bad("give two to four answers");
        }
        if right.is_empty() {
            return bad("mark the right answer");
        }
        q.seconds = q.seconds.clamp(5, 120);
    }
    Ok(questions)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    #[default]
    Off,
    /// Phones are joining and choosing names.
    Lobby,
    Question,
    /// Time is up: the right answer and how many chose each.
    Reveal,
    Scores,
    /// The scores after the last question.
    Final,
}

#[derive(Default)]
pub struct Game {
    questions: Vec<Question>,
    index: usize,
    phase: Phase,
    /// When this question opened and closes, in Unix milliseconds.
    opened: u64,
    closes: u64,
    /// This question's answers, by phone: which, and when.
    answers: BTreeMap<String, (usize, u64)>,
    scores: BTreeMap<String, u32>,
    /// What the question just closed gave each phone.
    gained: BTreeMap<String, u32>,
    /// How many teams play; 0 when everyone plays alone.
    teams: usize,
    team_of: BTreeMap<String, usize>,
}

impl Game {
    /// A new game in the lobby, with nobody's score carried over. Fewer than two `teams` is none.
    pub fn start(questions: Vec<Question>, teams: usize) -> Result<Game, String> {
        let questions = checked(questions)?;
        if questions.is_empty() {
            return Err("Write a question first".into());
        }
        let teams = if teams < 2 { 0 } else { teams.min(TEAMS.len()) };
        Ok(Game { questions, phase: Phase::Lobby, teams, ..Game::default() })
    }

    pub fn teams(&self) -> usize {
        self.teams
    }

    pub fn team_of(&self, phone: &str) -> Option<usize> {
        self.team_of.get(phone).copied()
    }

    /// Puts a phone in the team with the fewest of the phones `here`. A phone keeps its team.
    pub fn deal<'a>(&mut self, phone: &str, here: impl Iterator<Item = &'a str>) {
        if self.teams == 0 || self.team_of.contains_key(phone) {
            return;
        }
        let mut sizes = vec![0; self.teams];
        for team in here.filter_map(|p| self.team_of.get(p)) {
            sizes[*team] += 1;
        }
        let fewest = (0..self.teams).min_by_key(|i| sizes[*i]).unwrap_or(0);
        self.team_of.insert(phone.to_string(), fewest);
    }

    pub fn phase(&self) -> Phase {
        self.phase
    }

    pub fn index(&self) -> usize {
        self.index
    }

    pub fn total(&self) -> usize {
        self.questions.len()
    }

    pub fn closes(&self) -> u64 {
        self.closes
    }

    /// The question being asked or just asked.
    pub fn question(&self) -> Option<&Question> {
        matches!(self.phase, Phase::Question | Phase::Reveal).then(|| &self.questions[self.index])
    }

    /// The host's one button: lobby, question, answer, scores, next question, and at last off.
    pub fn next(&mut self, now: u64) {
        match self.phase {
            Phase::Off => {}
            Phase::Lobby => self.ask(0, now),
            Phase::Question => self.close(),
            Phase::Reveal => self.phase = if self.index + 1 < self.total() { Phase::Scores } else { Phase::Final },
            Phase::Scores => self.ask(self.index + 1, now),
            Phase::Final => *self = Game::default(),
        }
    }

    fn ask(&mut self, index: usize, now: u64) {
        self.index = index;
        self.phase = Phase::Question;
        self.opened = now;
        self.closes = now + u64::from(self.questions[index].seconds) * 1000;
        self.answers.clear();
        self.gained.clear();
    }

    /// A phone's answer to the question that closes at `asked`, which no other asking shares.
    /// Only the first counts.
    pub fn answer(&mut self, phone: &str, asked: u64, option: usize, now: u64) -> Result<(), &'static str> {
        if self.phase != Phase::Question || asked != self.closes || now > self.closes {
            return Err("That question is closed");
        }
        if option >= self.questions[self.index].answers.len() {
            return Err("There is no such answer");
        }
        self.answers.entry(phone.to_string()).or_insert((option, now));
        Ok(())
    }

    /// Ends the question and scores it.
    pub fn close(&mut self) {
        if self.phase != Phase::Question {
            return;
        }
        self.phase = Phase::Reveal;
        let right = self.questions[self.index].correct;
        let long = (self.closes - self.opened).max(1);
        for (phone, (option, at)) in &self.answers {
            if *option != right {
                continue;
            }
            let taken = at.saturating_sub(self.opened).min(long);
            let points = TOP_POINTS - (u64::from(TOP_POINTS / 2) * taken / long) as u32;
            *self.scores.entry(phone.clone()).or_default() += points;
            self.gained.insert(phone.clone(), points);
        }
    }

    pub fn answered(&self) -> usize {
        self.answers.len()
    }

    pub fn has_answered(&self, phone: &str) -> bool {
        self.answers.contains_key(phone)
    }

    pub fn answer_of(&self, phone: &str) -> Option<usize> {
        self.answers.get(phone).map(|a| a.0)
    }

    /// How many chose each answer.
    pub fn counts(&self) -> Vec<usize> {
        let n = self.question().map_or(0, |q| q.answers.len());
        (0..n).map(|i| self.answers.values().filter(|a| a.0 == i).count()).collect()
    }

    pub fn score(&self, phone: &str) -> u32 {
        self.scores.get(phone).copied().unwrap_or(0)
    }

    pub fn gained(&self, phone: &str) -> u32 {
        self.gained.get(phone).copied().unwrap_or(0)
    }
}

/// One line of the leaderboard.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Standing {
    pub name: String,
    pub score: u32,
}

/// The game as the big screen and the host see it.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuizView {
    pub phase: Phase,
    /// The question's number, from 0.
    pub index: usize,
    pub total: usize,
    pub question: String,
    pub answers: Vec<String>,
    /// The right answer. The host always has it; the screen shows it only after.
    pub correct: usize,
    pub counts: Vec<usize>,
    pub answered: usize,
    pub players: usize,
    /// Whole seconds left on the question.
    pub seconds_left: u64,
    /// Best first: players, or teams once a team game is under way.
    pub board: Vec<Standing>,
    /// How many teams play; 0 when everyone plays alone.
    pub teams: usize,
    /// Where phones join, for the lobby screen.
    pub join: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn question() -> Question {
        Question { text: "2+2?".into(), answers: vec!["3".into(), "4".into()], correct: 1, seconds: 10 }
    }

    #[test]
    fn a_game_runs_from_lobby_to_off_and_faster_scores_more() {
        let mut g = Game::start(vec![question(), question()], 0).unwrap();
        g.next(1000);
        assert_eq!((g.phase(), g.closes()), (Phase::Question, 11_000));
        g.answer("quick", 11_000, 1, 1000).unwrap();
        g.answer("slow", 11_000, 1, 11_000).unwrap();
        g.answer("wrong", 11_000, 0, 1000).unwrap();
        // The first answer stands.
        g.answer("wrong", 11_000, 1, 1000).unwrap();
        assert!(g.answer("late", 11_000, 1, 11_001).is_err());
        assert!(g.answer("other", 99, 1, 2000).is_err());
        assert!(g.answer("other", 11_000, 2, 2000).is_err());
        g.next(11_000);
        assert_eq!((g.phase(), g.counts()), (Phase::Reveal, vec![1, 2]));
        assert_eq!((g.score("quick"), g.score("slow"), g.score("wrong")), (1000, 500, 0));
        for expected in [Phase::Scores, Phase::Question, Phase::Reveal, Phase::Final, Phase::Off] {
            g.next(20_000);
            assert_eq!(g.phase(), expected);
        }
    }

    #[test]
    fn phones_are_dealt_to_the_smallest_team_and_stay_there() {
        let mut g = Game::start(vec![question()], 2).unwrap();
        g.deal("a", ["a"].into_iter());
        g.deal("b", ["a", "b"].into_iter());
        assert_ne!(g.team_of("a"), g.team_of("b"));
        // "a" has left, so its team is the empty one.
        g.deal("c", ["b", "c"].into_iter());
        assert_eq!(g.team_of("c"), g.team_of("a"));
        g.deal("a", ["b"].into_iter());
        assert_eq!(g.team_of("a"), g.team_of("c"));
        assert_eq!(Game::start(vec![question()], 1).unwrap().teams(), 0);
        assert_eq!(Game::start(vec![question()], 9).unwrap().teams(), TEAMS.len());
    }

    #[test]
    fn blank_answers_are_dropped_and_the_right_one_follows() {
        let mut q = question();
        q.answers = vec!["".into(), "3".into(), " ".into(), "4".into()];
        q.correct = 3;
        let q = checked(vec![q]).unwrap().remove(0);
        assert_eq!((q.answers, q.correct), (vec!["3".to_string(), "4".to_string()], 1));
        for bad in [Question { text: " ".into(), ..question() }, Question { correct: 5, ..question() }] {
            assert!(checked(vec![bad]).is_err());
        }
        assert!(Game::start(Vec::new(), 0).is_err());
    }
}
