//! Where a picture lands inside a box, matching CSS object-fit and object-position, as 1.x and the
//! Electron drafts (`next/fit.js`) do. The result is already clipped to the box, with the part of
//! the picture that shows as texture coordinates.

use sd_core::Rect;
use sd_core::layer::{Crop, Fit};

/// Where to draw, and which part of the picture (u0, v0, u1, v1) to draw there.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placed {
    pub dest: Rect,
    pub uv: [f32; 4],
}

pub fn fit(src_w: f32, src_h: f32, bx: Rect, fit: Fit, crop: Crop) -> Placed {
    if src_w <= 0.0 || src_h <= 0.0 || fit == Fit::Fill {
        return Placed { dest: bx, uv: [0.0, 0.0, 1.0, 1.0] };
    }
    let k = if fit == Fit::Contain { (bx.w / src_w).min(bx.h / src_h) } else { (bx.w / src_w).max(bx.h / src_h) };
    let (ax, ay) = match (fit, crop) {
        (Fit::Crop, Crop::Left) => (0.0, 0.5),
        (Fit::Crop, Crop::Right) => (1.0, 0.5),
        (Fit::Crop, Crop::Top) => (0.5, 0.0),
        (Fit::Crop, Crop::Bottom) => (0.5, 1.0),
        _ => (0.5, 0.5),
    };
    let (w, h) = (src_w * k, src_h * k);
    let full = Rect { x: bx.x + (bx.w - w) * ax, y: bx.y + (bx.h - h) * ay, w, h };
    // Clip to the box and move the texture coordinates with the cut.
    let x0 = full.x.max(bx.x);
    let y0 = full.y.max(bx.y);
    let x1 = (full.x + full.w).min(bx.x + bx.w);
    let y1 = (full.y + full.h).min(bx.y + bx.h);
    let uv = [(x0 - full.x) / full.w, (y0 - full.y) / full.h, (x1 - full.x) / full.w, (y1 - full.y) / full.h];
    Placed { dest: Rect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, uv }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BOX: Rect = Rect { x: 0.0, y: 0.0, w: 1920.0, h: 1080.0 };

    #[test]
    fn contain_letterboxes() {
        let p = fit(1000.0, 1000.0, BOX, Fit::Contain, Crop::Center);
        assert_eq!(p.dest, Rect::new(420.0, 0.0, 1080.0, 1080.0));
        assert_eq!(p.uv, [0.0, 0.0, 1.0, 1.0]);
    }

    #[test]
    fn cover_crops_evenly() {
        let p = fit(1000.0, 1000.0, BOX, Fit::Cover, Crop::Left);
        assert_eq!(p.dest, BOX);
        let cut = (1920.0 - 1080.0) / 2.0 / 1920.0;
        assert!((p.uv[1] - cut).abs() < 1e-6 && (p.uv[3] - (1.0 - cut)).abs() < 1e-6);
    }

    #[test]
    fn crop_keeps_a_side() {
        let p = fit(1920.0, 1080.0, Rect::new(0.0, 0.0, 640.0, 1080.0), Fit::Crop, Crop::Left);
        assert_eq!(p.uv[0], 0.0);
        assert!((p.uv[2] - 1.0 / 3.0).abs() < 1e-6);
        let p = fit(1920.0, 1080.0, Rect::new(0.0, 0.0, 640.0, 1080.0), Fit::Crop, Crop::Right);
        assert!((p.uv[0] - 2.0 / 3.0).abs() < 1e-6);
        assert_eq!(p.uv[2], 1.0);
    }
}
