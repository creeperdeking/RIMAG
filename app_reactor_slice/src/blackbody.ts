/**
 * sRGB of a blackbody for on-screen swatches.
 * Chromaticity is Planck's law integrated against the CIE 1931 2° observer,
 * then the sRGB D65 matrix. Negative channels are clipped and the remainder is
 * scaled to the brightest in-gamut color of that chromaticity, as in Mitchell
 * Charity's table. That color is then dimmed by the photopic luminance, with a
 * gentle power so room temperature is black and a body at 1500 K is fully bright.
 * Hotter than that keeps the full color; the visible glow fades in through the
 * Draper point, near 800 K.
 */

/** CIE 1931 2° color matching functions, 5 nm from 380 to 780 nm: [nm, x̄, ȳ, z̄]. */
const CMF: ReadonlyArray<readonly [number, number, number, number]> = [
  [380, 0.001368, 3.9e-05, 0.006450001],
  [385, 0.002236, 6.4e-05, 0.01054999],
  [390, 0.004243, 0.00012, 0.02005001],
  [395, 0.00765, 0.000217, 0.03621],
  [400, 0.01431, 0.000396, 0.06785001],
  [405, 0.02319, 0.00064, 0.1102],
  [410, 0.04351, 0.00121, 0.2074],
  [415, 0.07763, 0.00218, 0.3713],
  [420, 0.13438, 0.004, 0.6456],
  [425, 0.21477, 0.0073, 1.0390501],
  [430, 0.2839, 0.0116, 1.3856],
  [435, 0.3285, 0.01684, 1.62296],
  [440, 0.34828, 0.023, 1.74706],
  [445, 0.34806, 0.0298, 1.7826],
  [450, 0.3362, 0.038, 1.77211],
  [455, 0.3187, 0.048, 1.7441],
  [460, 0.2908, 0.06, 1.6692],
  [465, 0.2511, 0.0739, 1.5281],
  [470, 0.19536, 0.09098, 1.28764],
  [475, 0.1421, 0.1126, 1.0419],
  [480, 0.09564, 0.13902, 0.8129501],
  [485, 0.05795001, 0.1693, 0.6162],
  [490, 0.03201, 0.20802, 0.46518],
  [495, 0.0147, 0.2586, 0.3533],
  [500, 0.0049, 0.323, 0.272],
  [505, 0.0024, 0.4073, 0.2123],
  [510, 0.0093, 0.503, 0.1582],
  [515, 0.0291, 0.6082, 0.1117],
  [520, 0.06327, 0.71, 0.07824999],
  [525, 0.1096, 0.7932, 0.05725001],
  [530, 0.1655, 0.862, 0.04216],
  [535, 0.2257499, 0.9148501, 0.02984],
  [540, 0.2904, 0.954, 0.0203],
  [545, 0.3597, 0.9803, 0.0134],
  [550, 0.4334499, 0.9949501, 0.008749999],
  [555, 0.5120501, 1, 0.005749999],
  [560, 0.5945, 0.995, 0.0039],
  [565, 0.6784, 0.9786, 0.002749999],
  [570, 0.7621, 0.952, 0.0021],
  [575, 0.8425, 0.9154, 0.0018],
  [580, 0.9163, 0.87, 0.001650001],
  [585, 0.9786, 0.8163, 0.0014],
  [590, 1.0263, 0.757, 0.0011],
  [595, 1.0567, 0.6949, 0.001],
  [600, 1.0622, 0.631, 0.0008],
  [605, 1.0456, 0.5668, 0.0006],
  [610, 1.0026, 0.503, 0.00034],
  [615, 0.9384, 0.4412, 0.00024],
  [620, 0.8544499, 0.381, 0.00019],
  [625, 0.7514, 0.321, 0.0001],
  [630, 0.6424, 0.265, 4.999999e-05],
  [635, 0.5419, 0.217, 3e-05],
  [640, 0.4479, 0.175, 2e-05],
  [645, 0.3608, 0.1382, 1e-05],
  [650, 0.2835, 0.107, 0],
  [655, 0.2187, 0.0816, 0],
  [660, 0.1649, 0.061, 0],
  [665, 0.1212, 0.04458, 0],
  [670, 0.0874, 0.032, 0],
  [675, 0.0636, 0.0232, 0],
  [680, 0.04677, 0.017, 0],
  [685, 0.0329, 0.01192, 0],
  [690, 0.0227, 0.00821, 0],
  [695, 0.01584, 0.005723, 0],
  [700, 0.01135916, 0.004102, 0],
  [705, 0.008110916, 0.002929, 0],
  [710, 0.005790346, 0.002091, 0],
  [715, 0.004109457, 0.001484, 0],
  [720, 0.002899327, 0.001047, 0],
  [725, 0.00204919, 0.00074, 0],
  [730, 0.001439971, 0.00052, 0],
  [735, 0.0009999493, 0.0003611, 0],
  [740, 0.0006900786, 0.0002492, 0],
  [745, 0.0004760213, 0.0001719, 0],
  [750, 0.0003323011, 0.00012, 0],
  [755, 0.0002348261, 8.48e-05, 0],
  [760, 0.0001661505, 6e-05, 0],
  [765, 0.000117413, 4.24e-05, 0],
  [770, 8.307527e-05, 3e-05, 0],
  [775, 5.870652e-05, 2.12e-05, 0],
  [780, 4.150994e-05, 1.499e-05, 0],
];

const H = 6.62607015e-34;
const C = 299792458;
const K = 1.380649e-23;

function planck(nm: number, tempK: number): number {
  const lambda = nm * 1e-9;
  const exponent = H * C / (lambda * K * tempK);
  if (exponent > 700) return 0;
  return (2 * H * C * C) / (lambda ** 5 * (Math.exp(exponent) - 1));
}

function xyz(tempK: number): [number, number, number] {
  let x = 0;
  let y = 0;
  let z = 0;
  for (let i = 0; i < CMF.length; i += 1) {
    const [nm, cx, cy, cz] = CMF[i];
    const radiance = planck(nm, tempK);
    x += radiance * cx;
    y += radiance * cy;
    z += radiance * cz;
  }
  return [x, y, z];
}

function gamma(channel: number): number {
  const u = Math.min(1, Math.max(0, channel));
  if (u <= 0.0031308) return 12.92 * u;
  return 1.055 * u ** (1 / 2.4) - 0.055;
}

/** Photopic luminance is drawn at full brightness from this temperature upward. */
const FULL_GLOW_K = 1500;
/** Compresses the many decades of visible radiance into a screen brightness. */
const GLOW_GAMMA = 0.15;
let fullGlowLuminance = 0;

function glowScale(luminance: number): number {
  if (!(luminance > 0)) return 0;
  if (!(fullGlowLuminance > 0)) fullGlowLuminance = xyz(FULL_GLOW_K)[1];
  if (!(fullGlowLuminance > 0)) return 1;
  return Math.min(1, (luminance / fullGlowLuminance) ** GLOW_GAMMA);
}

const cssCache = new Map<number, string>();

/** CSS color for a blackbody at tempK. */
export function blackbodyCss(tempK: number): string {
  if (!Number.isFinite(tempK) || tempK < 1) return "#292524";
  const key = Math.max(1, Math.min(20000, Math.round(tempK)));
  const cached = cssCache.get(key);
  if (cached) return cached;
  const [x, y, z] = xyz(key);
  const r = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
  const g = -0.969266 * x + 1.8760108 * y + 0.041556 * z;
  const b = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
  const peak = Math.max(0, r, g, b);
  const scale = glowScale(y);
  // A trace of red still reads as red on the disk. Below this the visible flux is black.
  if (!(peak > 0) || !(scale > 0.004)) {
    cssCache.set(key, "#000000");
    return "#000000";
  }
  const channels = [r, g, b].map((channel) => Math.round(255 * gamma((Math.max(0, channel) / peak) * scale)));
  const css = channels.every((channel) => channel === 0)
    ? "#000000"
    : `rgb(${channels[0]},${channels[1]},${channels[2]})`;
  cssCache.set(key, css);
  return css;
}
