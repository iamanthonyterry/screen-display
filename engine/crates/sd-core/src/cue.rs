//! The cue list: the order a service runs in. Go and Back step through it.

use serde::{Deserialize, Serialize};

use crate::{Applied, Show, Take, ViewMode};

pub const MAX_CUES: usize = 200;

/// One step of a service: the scene it puts on air, and how.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Cue {
    pub id: String,
    pub name: String,
    /// A cue keeps this when the scene is removed, so the list shows what is missing.
    pub scene: String,
    /// The fade in milliseconds; 0 is a cut.
    #[serde(default)]
    pub ms: u32,
}

impl Show {
    fn cue_at(&self) -> Option<usize> {
        self.cues.iter().position(|c| c.id == self.cue)
    }

    fn playable(&self, c: &&Cue) -> bool {
        self.scene(&c.scene).is_some()
    }

    /// The first cue after the one on air (or in the list) whose scene is still there.
    pub(crate) fn cue_go(&mut self) -> Applied {
        let from = self.cue_at().map_or(0, |i| i + 1);
        let next = self.cues.iter().skip(from).find(|c| self.playable(c)).map(|c| c.id.clone());
        next.map_or(Applied::Already, |id| self.play_cue(&id))
    }

    pub(crate) fn cue_back(&mut self) -> Applied {
        let to = self.cue_at().unwrap_or(0);
        let previous = self.cues[..to].iter().rev().find(|c| self.playable(c)).map(|c| c.id.clone());
        previous.map_or(Applied::Already, |id| self.play_cue(&id))
    }

    /// Puts a cue on air. The pointer moves even when its scene is already there, so two cues
    /// in a row on one scene don't stick. Black and Logo stay as they are.
    pub(crate) fn play_cue(&mut self, id: &str) -> Applied {
        let Some(i) = self.cues.iter().position(|c| c.id == id) else { return Applied::Already };
        let cue = self.cues[i].clone();
        let before = self.program.clone();
        if before != cue.scene {
            self.program = cue.scene.clone();
            self.take = (cue.ms > 0).then(|| Take { from: before.clone(), to: cue.scene, ms: cue.ms, elapsed_ms: 0 });
        }
        self.cue = cue.id;
        self.preview = match self.view {
            // The next cue waits on Preview.
            ViewMode::PreviewProgram => self.cues[i + 1..].iter().find(|c| self.playable(c)).map_or(before, |c| c.scene.clone()),
            ViewMode::LiveEdit => self.program.clone(),
        };
        Applied::Changed
    }
}

#[cfg(test)]
mod tests {
    use crate::{Command, Show};

    fn run(show: &mut Show, json: &str) -> bool {
        show.apply(serde_json::from_str::<Command>(json).unwrap()).is_ok()
    }

    fn at(show: &Show) -> (&str, &str) {
        (show.cue.as_str(), show.program.as_str())
    }

    #[test]
    fn go_and_back_step_through_the_list() {
        let mut show = Show::default();
        let first = show.program.clone();
        assert!(run(&mut show, r#"{"c":"scene.new","id":"s2","name":"Two"}"#));
        assert!(run(&mut show, r#"{"c":"scene.new","id":"s3","name":"Three"}"#));
        for (id, scene) in [("a", "s2"), ("b", "s2"), ("c", "s3"), ("d", first.as_str())] {
            assert!(run(&mut show, &format!(r#"{{"c":"cue.add","id":"{id}","scene":"{scene}","ms":500}}"#)));
        }
        assert!(run(&mut show, r#"{"c":"cue.back"}"#));
        assert_eq!(show.cue, "", "Back before the start goes nowhere");
        assert!(run(&mut show, r#"{"c":"cue.go"}"#));
        assert!(run(&mut show, r#"{"c":"cue.go"}"#));
        assert_eq!(at(&show), ("b", "s2"), "the same scene twice still moves on");
        // A removed scene is stepped over, and two presses inside one fade move two cues.
        show.tick(600);
        assert!(run(&mut show, r#"{"c":"scene.remove","id":"s3"}"#));
        assert!(!run(&mut show, r#"{"c":"cue.jump","id":"c"}"#));
        assert!(run(&mut show, r#"{"c":"cue.go"}"#));
        assert_eq!(at(&show), ("d", first.as_str()));
        assert!(run(&mut show, r#"{"c":"cue.go"}"#));
        assert_eq!(show.cue, "d");
        assert!(run(&mut show, r#"{"c":"cue.back"}"#));
        assert_eq!(at(&show), ("b", "s2"));
        // Removing the cue on air leaves the list at the one before it.
        assert!(run(&mut show, r#"{"c":"cue.remove","id":"b"}"#));
        assert_eq!(show.cue, "a");
        assert!(run(&mut show, r#"{"c":"cue.move","id":"d","by":-1}"#));
        assert_eq!(show.cues.iter().map(|c| c.id.as_str()).collect::<String>(), "adc");
        assert!(!run(&mut show, r#"{"c":"cue.update","id":"a","ms":50}"#));
    }

    #[test]
    fn an_old_show_has_no_cues_and_a_damaged_list_is_mended() {
        let mut old = serde_json::to_value(Show::default()).unwrap();
        old.as_object_mut().unwrap().remove("cues");
        old.as_object_mut().unwrap().remove("cue");
        let mut show: Show = serde_json::from_value(old).unwrap();
        assert!(show.cues.is_empty());
        let cue = super::Cue { id: "a".into(), name: "A".into(), scene: "gone".into(), ms: 9 };
        show.cues = vec![cue.clone(), cue];
        show.cue = "zz".into();
        let show = show.repaired();
        assert_eq!((show.cues.len(), show.cues[0].ms, show.cue.as_str()), (1, 100, ""));
    }
}
