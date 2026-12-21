// Shared join QR choices for the dashboard, output windows and NDI drawing.

export const QR_MODES = ['off', 'corner', 'full'];
export const QR_CORNERS = ['br', 'bl', 'tr', 'tl'];
export const QR_SIZES = ['small', 'medium', 'large'];
export const QR_CORNER_LABELS = { br: 'bottom right', bl: 'bottom left', tr: 'top right', tl: 'top left' };
export const QR_CORNER_OPTION_LABELS = { br: 'Bottom right', bl: 'Bottom left', tr: 'Top right', tl: 'Top left' };
export const QR_SIZE_LABELS = { small: 'Small', medium: 'Medium', large: 'Large' };
export const QR_CAPTION_MAX = 28;
export const QR_DEFAULTS = { corner: 'br', size: 'medium', caption: 'Scan to join', showUrl: false };

// Sizes and spacing for the corner card on the 1280x720 NDI picture.
export const QR_CORNER_NDI = {
  small: { size: 0.22, pad: 0.012, caption: 0.022, url: 0.015, radius: 0.02 },
  medium: { size: 0.30, pad: 0.015, caption: 0.028, url: 0.018, radius: 0.024 },
  large: { size: 0.38, pad: 0.018, caption: 0.033, url: 0.021, radius: 0.028 },
};

export function pickQrCorner(value) {
  return QR_CORNERS.includes(value) ? value : QR_DEFAULTS.corner;
}

export function pickQrSize(value) {
  return QR_SIZES.includes(value) ? value : QR_DEFAULTS.size;
}

export function cleanQrCaption(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, QR_CAPTION_MAX);
}
