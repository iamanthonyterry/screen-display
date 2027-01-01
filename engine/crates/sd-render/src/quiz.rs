//! The quiz as the room sees it, as one full-frame picture.

use image::{RgbaImage, imageops};
use sd_core::quiz::{Phase, QuizView, TEAMS};

use crate::words::{Look, Words};

const BACK: [u8; 4] = [22, 16, 40, 255];
const PANEL: [u8; 4] = [48, 38, 78, 255];
/// Each answer's color and shape, the same as on the phones (`beam/public/style.css`).
const ANSWERS: [([u8; 4], &str); 4] =
    [([123, 63, 228, 255], "★"), ([200, 92, 0, 255], "●"), ([11, 125, 109, 255], "■"), ([196, 37, 98, 255], "♥\u{FE0E}")];

/// In `TEAMS` order, the same as on the phones (`beam/public/join.js`).
const TEAM_COLORS: [[u8; 4]; 5] = [[190, 40, 40, 255], [30, 95, 200, 255], [35, 125, 50, 255], [140, 105, 0, 255], [95, 100, 110, 255]];

/// Where the lobby's join code goes.
pub(crate) const CODE: sd_core::Rect = sd_core::Rect { x: 710.0, y: 330.0, w: 500.0, h: 500.0 };

/// Smaller letters for longer words, so they stay in their box.
fn fitted(text: &str, size: f32, long: usize) -> f32 {
    let n = text.chars().count();
    if n > long { (size * (long as f32 / n as f32).sqrt()).max(28.0) } else { size }
}

pub(crate) fn draw(words: &mut Words, view: &QuizView) -> RgbaImage {
    let mut picture = RgbaImage::from_pixel(1920, 1080, image::Rgba(BACK));
    let mut tile = |text: &str, size: f32, (x, y, w, h): (u32, u32, u32, u32), fill: Option<[u8; 4]>| {
        let drawn = words.draw(&Look::tile(text, size, w, h, fill));
        imageops::overlay(&mut picture, &drawn, x.into(), y.into());
    };
    match view.phase {
        Phase::Off => {}
        Phase::Lobby => {
            tile("Join the quiz", 130.0, (0, 40, 1920, 180), None);
            tile(&view.join, 56.0, (0, 220, 1920, 90), None);
            let players = if view.players == 1 { "1 player".to_string() } else { format!("{} players", view.players) };
            let teams = if view.teams > 0 { format!(" in {} teams", view.teams) } else { String::new() };
            tile(&format!("{players}{teams}"), 60.0, (0, 850, 1920, 90), None);
            let names: Vec<&str> = view.board.iter().map(|s| s.name.as_str()).collect();
            let more = if view.players > names.len() { "  …" } else { "" };
            tile(&format!("{}{more}", names.join("  ·  ")), 34.0, (60, 950, 1800, 110), None);
        }
        Phase::Question | Phase::Reveal => {
            let open = view.phase == Phase::Question;
            tile(&format!("Question {} of {}", view.index + 1, view.total), 36.0, (0, 24, 1920, 60), None);
            tile(&view.question, fitted(&view.question, 72.0, 80), (80, 96, 1760, 300), Some(PANEL));
            if open {
                tile(&view.seconds_left.to_string(), 110.0, (80, 420, 260, 160), Some(PANEL));
                tile(&format!("{} of {} answered", view.answered, view.players), 44.0, (1240, 450, 600, 100), None);
            } else {
                tile("Answers are in", 56.0, (0, 450, 1920, 100), None);
            }
            for (i, answer) in view.answers.iter().enumerate().take(ANSWERS.len()) {
                let (mut color, shape) = ANSWERS[i];
                let mut text = format!("{shape}  {answer}");
                if !open {
                    let chose = view.counts.get(i).copied().unwrap_or(0);
                    text = format!("{text}   —   {chose}");
                    if i == view.correct {
                        text = format!("✔\u{FE0E}  {text}");
                    } else {
                        color = color.map(|c| c / 3);
                        color[3] = 255;
                    }
                }
                let at = (80 + 890 * (i as u32 % 2), 610 + 230 * (i as u32 / 2), 870, 210);
                tile(&text, fitted(&text, 58.0, 30), at, Some(color));
            }
        }
        Phase::Scores | Phase::Final => {
            let title = match (view.phase == Phase::Final, view.teams > 0) {
                (true, true) => "Winning teams",
                (true, false) => "Winners",
                (false, true) => "Team leaderboard",
                (false, false) => "Leaderboard",
            };
            tile(title, 110.0, (0, 40, 1920, 170), None);
            for (i, standing) in view.board.iter().take(5).enumerate() {
                let fill = match TEAMS.iter().position(|name| view.teams > 0 && standing.name == *name) {
                    Some(team) => TEAM_COLORS[team],
                    None if i == 0 => ANSWERS[0].0,
                    None => PANEL,
                };
                let text = format!("{}.  {}   —   {}", i + 1, standing.name, standing.score);
                tile(&text, 60.0, (360, 250 + 150 * i as u32, 1200, 130), Some(fill));
            }
        }
    }
    picture
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_right_answer_keeps_its_color_once_time_is_up() {
        let mut view = QuizView {
            phase: Phase::Reveal,
            total: 1,
            question: "2+2?".into(),
            answers: vec!["3".into(), "4".into()],
            correct: 1,
            counts: vec![1, 2],
            ..Default::default()
        };
        let picture = draw(&mut Words::new(), &view);
        assert_eq!(picture.get_pixel(1000, 620).0, ANSWERS[1].0);
        assert_ne!(picture.get_pixel(100, 620).0, ANSWERS[0].0);
        view.phase = Phase::Question;
        assert_eq!(draw(&mut Words::new(), &view).get_pixel(100, 620).0, ANSWERS[0].0);
    }
}
