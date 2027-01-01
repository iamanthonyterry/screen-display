//! Text, clock and timer layers, drawn on the CPU into pictures. Titles are set in Fraunces
//! (SIL Open Font License, in `../fonts`); clocks, timers and missing letters use system fonts.

use chrono::{DateTime, Local, Timelike};
use cosmic_text::{Align, Attrs, Buffer, Color, Family, FontSystem, Metrics, Shaping, SwashCache, Weight};
use sd_core::Rgba;
use sd_core::layer::{Layer, LayerKind, timer_words};

/// Everything a layer's picture depends on.
pub struct Look {
    /// A text layer, as against a clock or timer, whose digits stay in the system's font.
    title: bool,
    words: String,
    color: [u8; 4],
    fill: Option<[u8; 4]>,
    size: f32,
    width: u32,
    height: u32,
}

fn bytes(c: Rgba) -> [u8; 4] {
    [c.r, c.g, c.b, c.a].map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8)
}

impl Look {
    /// `None` for layers that aren't words.
    pub fn of(layer: &Layer, now: DateTime<Local>) -> Option<Look> {
        let (words, color, size, fill) = match &layer.kind {
            LayerKind::Text { text, color, size, fill } => (text.clone(), color, size, fill),
            LayerKind::Clock { color, size, fill, seconds, hour24 } => {
                let hour = if *hour24 { now.hour() } else { now.hour12().1 };
                let mut words = format!("{hour}:{:02}", now.minute());
                if *seconds {
                    words += &format!(":{:02}", now.second());
                }
                if !hour24 {
                    words += if now.hour() < 12 { " AM" } else { " PM" };
                }
                (words, color, size, fill)
            }
            LayerKind::Timer { color, size, fill, down, duration, since, held } => {
                let now = u64::try_from(now.timestamp_millis()).unwrap_or(0);
                (timer_words(*down, *duration, *since, *held, now), color, size, fill)
            }
            _ => return None,
        };
        Some(Look {
            title: matches!(layer.kind, LayerKind::Text { .. }),
            words,
            color: bytes(*color),
            fill: fill.map(bytes),
            size: size.clamp(8.0, 400.0),
            width: (layer.rect.w as u32).clamp(8, 1920),
            height: (layer.rect.h as u32).clamp(8, 1080),
        })
    }

    /// White words in a box, for the quiz screen.
    pub(crate) fn tile(words: &str, size: f32, width: u32, height: u32, fill: Option<[u8; 4]>) -> Look {
        Look { title: false, words: words.into(), color: [255; 4], fill, size, width, height }
    }

    pub fn key(&self) -> String {
        let Look { title, words, color, fill, size, width, height } = self;
        format!("text:{title}{color:?}{fill:?}{size}:{width}x{height}:{words}")
    }
}

pub struct Words {
    /// Loading the system's fonts takes a moment, so it waits for the first words.
    fonts: Option<FontSystem>,
    cache: SwashCache,
}

impl Words {
    pub fn new() -> Self {
        Words { fonts: None, cache: SwashCache::new() }
    }

    /// The words, centred in the layer's box; what doesn't fit is cut off.
    pub fn draw(&mut self, look: &Look) -> image::RgbaImage {
        let fonts = self.fonts.get_or_insert_with(|| {
            let mut fonts = FontSystem::new();
            fonts.db_mut().load_font_data(include_bytes!("../fonts/Fraunces-Bold.ttf").to_vec());
            fonts
        });
        let background = look.fill.unwrap_or([0; 4]);
        let mut picture = image::RgbaImage::from_pixel(look.width, look.height, image::Rgba(background));
        let line = look.size * 1.2;
        let mut buffer = Buffer::new(fonts, Metrics::new(look.size, line));
        buffer.set_size(Some(look.width as f32), None);
        let family = if look.title { Family::Name("Fraunces") } else { Family::SansSerif };
        let attrs = Attrs::new().family(family).weight(Weight::BOLD);
        buffer.set_text(&look.words, &attrs, Shaping::Advanced, Some(Align::Center));
        buffer.shape_until_scroll(fonts, false);
        let top = ((look.height as f32 - buffer.layout_runs().count() as f32 * line) / 2.0).max(0.0) as i32;
        let [r, g, b, a] = look.color;
        buffer.draw(fonts, &mut self.cache, Color::rgba(r, g, b, a), |x, y, w, h, color| {
            let [r, g, b, a] = color.as_rgba();
            if a == 0 {
                return;
            }
            for y in y + top..y + top + h as i32 {
                for x in x..x + w as i32 {
                    if x >= 0 && y >= 0 && (x as u32) < look.width && (y as u32) < look.height {
                        // Straight alpha "over": the letter's edge on whatever is behind it.
                        let under = picture.get_pixel_mut(x as u32, y as u32);
                        let (top_a, under_a) = (f32::from(a) / 255.0, f32::from(under[3]) / 255.0);
                        let out = top_a + under_a * (1.0 - top_a);
                        for (i, c) in [r, g, b].into_iter().enumerate() {
                            under[i] = ((f32::from(c) * top_a + f32::from(under[i]) * under_a * (1.0 - top_a)) / out).round() as u8;
                        }
                        under[3] = (out * 255.0).round() as u8;
                    }
                }
            }
        });
        picture
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sd_core::Rect;

    #[test]
    fn words_are_drawn_in_their_color_on_their_fill() {
        let kind = LayerKind::Text { text: "Welcome".into(), color: Rgba::WHITE, size: 80.0, fill: Some(Rgba::BLACK) };
        let layer = Layer::new("t", "Text", kind, Rect::new(0.0, 0.0, 600.0, 200.0));
        let picture = Words::new().draw(&Look::of(&layer, Local::now()).unwrap());
        assert_eq!(picture.get_pixel(0, 0).0, [0, 0, 0, 255]);
        assert!(picture.pixels().filter(|p| p[0] > 200).count() > 500, "no letters were drawn");
    }

    #[test]
    fn titles_are_set_in_the_bundled_fraunces() {
        let mut words = Words::new();
        words.draw(&Look::of(&Layer::new("t", "Text", title("a"), Rect::FULL), Local::now()).unwrap());
        let fonts = words.fonts.expect("loaded by the first draw");
        assert!(fonts.db().faces().any(|f| f.families.iter().any(|(name, _)| name == "Fraunces")), "the family name changed");
    }

    fn title(text: &str) -> LayerKind {
        LayerKind::Text { text: text.into(), color: Rgba::WHITE, size: 80.0, fill: None }
    }
}
