//! Turns strokes into triangles, smoothed the way 1.x draws them (quadratic curves through the
//! midpoints) and with width following pen pressure. Finished strokes keep their triangles between
//! frames; only the stroke being drawn is redone each frame.

use bytemuck::{Pod, Zeroable};
use lyon::math::point;
use lyon::path::Path;
use lyon::tessellation::{
    BuffersBuilder, FillOptions, FillTessellator, FillVertex, LineCap, LineJoin, StrokeOptions, StrokeTessellator, StrokeVertex,
    VertexBuffers,
};
use sd_core::Stroke;

#[repr(C)]
#[derive(Clone, Copy, Debug, Pod, Zeroable)]
pub struct InkVertex {
    pub pos: [f32; 2],
    /// Premultiplied.
    pub color: [f32; 4],
}

/// One stroke's triangles. The glow (if any) comes first as its own wider, fainter pieces.
#[derive(Clone, Debug, Default)]
pub struct StrokeMesh {
    pub id: u64,
    pub erase: bool,
    /// Each piece is drawn with its own stencil value, so overlapping triangles inside a piece
    /// never darken a see-through pen.
    pub pieces: Vec<VertexBuffers<InkVertex, u32>>,
}

const TOLERANCE: f32 = 0.25;

/// Pressure 0 to 1 to a width multiplier. A device without pressure sends 1.
fn pressure_width(p: f32) -> f32 {
    0.35 + 0.65 * p.clamp(0.0, 1.0)
}

fn path_of(s: &Stroke) -> Path {
    let pts = &s.points;
    let mut b = Path::builder_with_attributes(1);
    let at = |i: usize| point(pts[i].x, pts[i].y);
    let w = |i: usize| [pressure_width(pts[i].p)];
    b.begin(at(0), &w(0));
    if pts.len() == 2 {
        b.line_to(at(1), &w(1));
    } else {
        for i in 1..pts.len() - 1 {
            let mid = point((pts[i].x + pts[i + 1].x) / 2.0, (pts[i].y + pts[i + 1].y) / 2.0);
            let mw = [(pressure_width(pts[i].p) + pressure_width(pts[i + 1].p)) / 2.0];
            b.quadratic_bezier_to(at(i), mid, &mw);
        }
        let last = pts.len() - 1;
        b.line_to(at(last), &w(last));
    }
    b.end(false);
    b.build()
}

fn piece(s: &Stroke, width: f32, color: [f32; 4]) -> VertexBuffers<InkVertex, u32> {
    let mut out: VertexBuffers<InkVertex, u32> = VertexBuffers::new();
    let pts = &s.points;
    if pts.is_empty() {
        return out;
    }
    // A single tap (or a stroke that never moved) is a dot.
    let moved = pts.iter().any(|p| (p.x - pts[0].x).abs() > 0.01 || (p.y - pts[0].y).abs() > 0.01);
    if !moved {
        let r = width * pressure_width(pts[0].p) / 2.0;
        let _ = FillTessellator::new().tessellate_circle(
            point(pts[0].x, pts[0].y),
            r.max(0.5),
            &FillOptions::tolerance(TOLERANCE),
            &mut BuffersBuilder::new(&mut out, |v: FillVertex| InkVertex { pos: v.position().to_array(), color }),
        );
        return out;
    }
    let cap = if s.round { LineCap::Round } else { LineCap::Butt };
    let opts = StrokeOptions::tolerance(TOLERANCE)
        .with_line_width(width)
        .with_line_cap(cap)
        .with_line_join(LineJoin::Round)
        .with_variable_line_width(0);
    let _ = StrokeTessellator::new().tessellate_path(
        &path_of(s),
        &opts,
        &mut BuffersBuilder::new(&mut out, |v: StrokeVertex| InkVertex { pos: v.position().to_array(), color }),
    );
    out
}

pub fn tessellate(s: &Stroke) -> StrokeMesh {
    let mut pieces = Vec::new();
    // The eraser only needs coverage; its color is ignored by its blend.
    let color = s.color.with_alpha(if s.erase { 1.0 } else { s.alpha }).premultiplied();
    if s.glow > 0.0 && !s.erase {
        // A soft glow like the 1.x canvas shadow, from two wider faint passes under the line.
        for (extra, a) in [(s.glow, 0.12), (s.glow * 0.5, 0.2)] {
            pieces.push(piece(s, s.width + extra, s.color.with_alpha(a * s.alpha).premultiplied()));
        }
    }
    pieces.push(piece(s, s.width, color));
    StrokeMesh { id: s.id, erase: s.erase, pieces }
}

/// Keeps finished strokes' triangles, matched by stroke id and position.
#[derive(Default)]
pub struct InkCache {
    meshes: Vec<StrokeMesh>,
}

impl InkCache {
    /// Brings the cache in line with the drawing and returns every mesh to draw, oldest first.
    pub fn update<'a, 's>(&'a mut self, strokes: &[Stroke], live: impl Iterator<Item = &'s Stroke>) -> (&'a [StrokeMesh], Vec<StrokeMesh>) {
        let same = self.meshes.iter().zip(strokes).take_while(|(m, s)| m.id == s.id && s.id != 0).count();
        self.meshes.truncate(same);
        self.meshes.extend(strokes[same..].iter().map(tessellate));
        (&self.meshes, live.filter(|s| !s.points.is_empty()).map(tessellate).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sd_core::{Point, Rgba};

    fn stroke(id: u64, pts: &[(f32, f32)]) -> Stroke {
        let mut s = Stroke::with_pen(0, 1.0, Rgba::WHITE);
        s.id = id;
        s.points = pts.iter().map(|&(x, y)| Point::new(x, y)).collect();
        s
    }

    #[test]
    fn line_and_dot_make_triangles() {
        let m = tessellate(&stroke(1, &[(0.0, 0.0), (100.0, 0.0), (200.0, 50.0)]));
        assert_eq!(m.pieces.len(), 1);
        assert!(m.pieces[0].indices.len() >= 6);
        let xs: Vec<f32> = m.pieces[0].vertices.iter().map(|v| v.pos[0]).collect();
        let max = xs.iter().cloned().fold(f32::MIN, f32::max);
        assert!((max - 203.0).abs() < 2.0, "round cap reaches half the width past the end, got {max}");
        let dot = tessellate(&stroke(2, &[(10.0, 10.0)]));
        assert!(!dot.pieces[0].indices.is_empty());
    }

    #[test]
    fn glow_adds_pieces() {
        let mut s = Stroke::with_pen(3, 1.0, Rgba::WHITE);
        s.points = vec![Point::new(0.0, 0.0), Point::new(50.0, 50.0)];
        assert_eq!(tessellate(&s).pieces.len(), 3);
    }

    #[test]
    fn cache_reuses_and_rebuilds() {
        let mut c = InkCache::default();
        let a = stroke(1, &[(0.0, 0.0), (10.0, 10.0)]);
        let b = stroke(2, &[(0.0, 0.0), (20.0, 10.0)]);
        assert_eq!(c.update(&[a.clone(), b.clone()], std::iter::empty()).0.len(), 2);
        // undo, then a new stroke in the same place: the new id forces a rebuild
        let n = stroke(3, &[(5.0, 5.0), (6.0, 6.0)]);
        let (m, _) = c.update(&[a.clone(), n], std::iter::empty());
        assert_eq!(m[1].id, 3);
        assert_eq!(c.update(&[], std::iter::empty()).0.len(), 0);
    }
}
